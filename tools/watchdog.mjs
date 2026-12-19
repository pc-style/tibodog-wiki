// Deterministic freshness and delivery-health check for the monitor's scheduled
// firing. The tibo-detector plugin runs it in agent.start: routine outcomes
// cancel the model turn; only a typed exception lets the turn run.
//
// Usage: node tools/watchdog.mjs [--service running|stopped] [--owner-state none|idle|running|awaiting-approval|error|unknown]
//   Without --service it asks `amp orb service status`; without --owner-state a reserved worker is 'unverified'.
// Prints one JSON decision: { outcome, reason, detail, facts }, where outcome is
//   healthy      live game, origin/main and production agree; nothing is pending
//   in-progress  an automatic job, post-push resume or running worker owns the mismatch
//   queue        no owner and no result for this target: queue the programmatic updater
//   start-service  a queued job is waiting for a stopped tibo-updates service
//   exception    something needs judgment; `reason` is the typed cause
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STALE_LOCK_MS = 70 * 60 * 1000; // the queue kills an automatic job after 60 minutes
export const UNDELIVERED_MS = 10 * 60 * 1000; // result callbacks retry every 5 seconds
export const RESUME_ATTEMPTS = 3;
// Workers have shipped in at most about 36 minutes; a reservation this old needs a look.
export const STALE_WORKER_MS = 3 * 60 * 60 * 1000;
const MAIN = /^main-[A-Za-z0-9_-]{8}\.js$/;

export function decide(f) {
  const exception = (reason, detail) => ({ outcome: 'exception', reason, detail });
  if (f.lockAgeMs != null) {
    return f.lockAgeMs > STALE_LOCK_MS
      ? exception('stale-lock', '.amp/detector/automatic.lock outlived the 60-minute job timeout; inspect the process before removing it')
      : { outcome: 'in-progress', reason: 'automatic-running', detail: 'The programmatic updater holds the delivery lock' };
  }
  if (f.error) return exception('fetch-failed', f.error);
  const current = f.live === f.documented && f.unreviewed.length === 0;
  const live = f.production.commit === f.originSha.slice(0, 7) && f.production.main === f.documented;
  // The queue service pauses while a worker reserves delivery.
  if (f.owner) {
    if (f.ownerState === 'running') {
      return f.ownerAgeMs > STALE_WORKER_MS
        ? exception('worker-stale', `Worker ${f.owner} has reserved delivery for over 3 hours and is still running; check it is progressing`)
        : { outcome: 'in-progress', reason: 'worker-running', detail: `Worker ${f.owner} owns delivery` };
    }
    if (current && live) return exception('stale-owner', `Wiki is current but ${f.owner} still reserves delivery (${f.ownerState})`);
    return exception('worker-stopped', `Worker ${f.owner} is ${f.ownerState} while the game serves ${f.live} and origin/main documents ${f.documented}`);
  }
  const undelivered = f.jobs.find((j) => j.pending && j.resultAgeMs != null);
  if (undelivered) {
    return undelivered.resultAgeMs > UNDELIVERED_MS
      ? exception('result-undelivered', `Job ${undelivered.id} finished but its result callback has not been delivered`)
      : { outcome: 'in-progress', reason: 'result-delivering', detail: `Job ${undelivered.id} is delivering its result` };
  }
  const queued = f.jobs.find((j) => j.pending);
  if (queued) {
    if (f.service === 'running') return { outcome: 'in-progress', reason: 'job-queued', detail: `Job ${queued.id} is queued for the running tibo-updates service` };
    if (f.service === 'stopped') return { outcome: 'start-service', reason: 'service-stopped', detail: `Job ${queued.id} is waiting for tibo-updates` };
    return exception('service-unverified', `Job ${queued.id} is queued and the tibo-updates state could not be read`);
  }
  if (f.checkpoint) {
    // A newer delivery already replaced this one; resume closes it without verifying.
    if (f.checkpoint.superseded) return { outcome: 'queue', reason: 'post-push-resume', detail: `Close superseded checkpoint ${f.checkpoint.sha}` };
    return (f.checkpoint.failures?.length ?? 0) >= RESUME_ATTEMPTS
      ? exception('post-push-recovery-exhausted', `Pushed ${f.checkpoint.sha}; post-push verification failed ${f.checkpoint.failures.length} times: ${f.checkpoint.failures.at(-1)?.error}`)
      : { outcome: 'queue', reason: 'post-push-resume', detail: `Resume verification of pushed ${f.checkpoint.sha}` };
  }
  if (current && live) return { outcome: 'healthy', reason: 'up-to-date', detail: `Game, origin/main and production document ${f.live}` };
  if (current) return exception('deploy-lag', `Production runs ${f.production.commit} (${f.production.main}); origin/main is ${f.originSha.slice(0, 7)} (${f.documented}) and nothing owns delivery`);
  // Only the newest result counts: after a rollback an old escalation is history.
  const result = f.jobs.filter((j) => j.code != null).sort((a, b) => a.resultAgeMs - b.resultAgeMs)[0];
  if (result?.live === f.live && result.code !== 0) return exception('escalation-unowned', `Automatic job ${result.id} ended with code ${result.code} for ${f.live} and no worker owns it`);
  return { outcome: 'queue', reason: 'programmatic', detail: `Game serves ${f.live}; origin/main documents ${f.documented}${f.unreviewed.length ? ` with ${f.unreviewed.length} unreviewed` : ''}` };
}

const get = async (url) => {
  const r = await fetch(`${url}${url.includes('?') ? '&' : '?'}fresh=${Date.now()}`, { headers: { 'cache-control': 'no-cache' }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${url}`);
  return r.text();
};
const readJson = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };

export async function collect(root, { ownerState = null, service = null } = {}, now = Date.now()) {
  const detector = join(root, '.amp/detector');
  const jobsDir = join(detector, 'jobs');
  const files = existsSync(jobsDir) ? readdirSync(jobsDir) : [];
  // A job file stays until its result callback is delivered; result files stay as history.
  const ids = new Set(files.filter((f) => /\.(job|result)\.json$/.test(f)).map((f) => f.replace(/\.(job|result)\.json$/, '')));
  const jobs = [...ids].map((id) => {
    const resultFile = join(jobsDir, `${id}.result.json`);
    const result = readJson(resultFile);
    return { id, pending: files.includes(`${id}.job.json`), live: result?.live ?? null, code: result?.code ?? null,
      resultAgeMs: result ? now - statSync(resultFile).mtimeMs : null };
  });
  const lock = join(detector, 'automatic.lock');
  const ownerFile = join(detector, 'agent-owner.json');
  const reserved = existsSync(ownerFile);
  const facts = {
    // Any reservation pauses the queue, even one without a readable thread.
    owner: reserved ? readJson(ownerFile)?.thread?.match(/T-[0-9a-f-]{36}/)?.[0] ?? 'unknown' : null, ownerState, service,
    ownerAgeMs: reserved ? now - statSync(ownerFile).mtimeMs : null,
    lockAgeMs: existsSync(lock) ? now - statSync(lock).mtimeMs : null,
    checkpoint: readJson(join(detector, 'automatic-checkpoint.json')),
    jobs,
  };
  // The updater fetches the same refs while it holds the lock; do not race it.
  if (facts.lockAgeMs != null && facts.lockAgeMs <= STALE_LOCK_MS) return facts;
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', timeout: 20000 }).trim();
    const [html, api] = await Promise.all([get('https://tibo.dog/'), get('https://www.tibodog.wiki/api/index.json'), git('fetch', '--quiet', 'origin', 'main')]);
    const entries = new Set([...html.matchAll(/<script\b[^>]*\bsrc=["'][^"']*\/assets\/(main-[A-Za-z0-9_-]{8}\.js)["'][^>]*>/g)].map((m) => m[1]));
    if (entries.size !== 1) throw new Error('Game entry parse failed');
    const meta = JSON.parse(api).meta;
    Object.assign(facts, {
      live: [...entries][0],
      documented: JSON.parse(git('show', 'origin/main:data/build.json')).main,
      unreviewed: JSON.parse(git('show', 'origin/main:data/builds.json')).filter((b) => b.status !== 'reviewed').map((b) => b.main),
      originSha: git('rev-parse', 'origin/main'),
      production: { commit: meta?.wiki?.commit, main: meta?.build?.main },
    });
    if (facts.checkpoint?.sha && facts.checkpoint.sha !== facts.originSha) {
      try { git('merge-base', '--is-ancestor', facts.checkpoint.sha, 'origin/main'); facts.checkpoint.superseded = true; } catch { facts.checkpoint.superseded = false; }
    }
    if (!MAIN.test(facts.documented ?? '') || !MAIN.test(facts.production.main ?? '') || !/^[a-f0-9]{7}$/.test(facts.production.commit ?? '')) throw new Error('Build metadata parse failed');
  } catch (e) {
    // A fetch or parse failure is never evidence of no change.
    facts.error = String(e.message).slice(0, 300);
  }
  return facts;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  // Standalone runs observe the service themselves. Thread state needs the Amp API,
  // so an unspecified owner state is reported as unverified, never as stopped.
  const ownerState = arg('--owner-state') ?? 'unverified';
  let service = arg('--service');
  if (!service) {
    try { service = /active \(running\)/.test(execFileSync('amp', ['orb', 'service', 'status', 'tibo-updates'], { encoding: 'utf8', timeout: 20000 })) ? 'running' : 'stopped'; }
    catch { service = 'unverified'; }
  }
  const facts = await collect(root, { ownerState: ownerState === 'none' ? null : ownerState, service });
  console.log(JSON.stringify({ ...decide(facts), facts }));
}
