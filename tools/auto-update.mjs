// Event entry point: code does detection, import, checks, Git and live verification.
// Exit 20 requests writing/schema work; exit 75 means the new build's archive is
// still not ready (a dependency, not a semantic change). Failures preserve the
// isolated worktree. After a push, every failure leaves a checkpoint; the next
// run (or --resume) verifies that pushed commit instead of importing again.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { measureProcess } from './update-measurements.mjs';
import { buildOnce } from './build-receipt.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const resumeOnly = process.argv.includes('--resume');
if (!process.argv.includes('--ship') && !resumeOnly) throw new Error('Use --ship for delivery, --resume to verify a pushed commit, or tools/update.mjs for a read-only check');
const measurement = measureProcess(root, 'automatic');
// CI tracking goes through the monitor's webhook. Without it (for example in a
// worker checkout) stop before importing or pushing anything.
const webhookFile = join(root, '.amp/detector/webhook-url');
const webhook = existsSync(webhookFile) ? readFileSync(webhookFile, 'utf8').trim() : '';
if (!/^https:\/\/\S+$/.test(webhook)) {
  console.error('automatic: blocked: CI webhook capability (.amp/detector/webhook-url) is missing in this checkout; nothing imported or pushed. Run this only in the monitor checkout; workers deliver with the wiki-update skill');
  measurement.finish('failed', { exitCode: 1, failure: 'ci-webhook-missing' });
  process.exit(1);
}
const checkpointFile = join(root, '.amp/detector/automatic-checkpoint.json');
const readCheckpoint = () => (existsSync(checkpointFile) ? JSON.parse(readFileSync(checkpointFile, 'utf8')) : null);
const saveCheckpoint = (value) => { writeFileSync(`${checkpointFile}.tmp`, JSON.stringify(value, null, 2)); renameSync(`${checkpointFile}.tmp`, checkpointFile); };
const lock = join(root, '.amp/detector/automatic.lock');
mkdirSync(dirname(lock), { recursive: true });
try { mkdirSync(lock); } catch (e) {
  if (e.code !== 'EEXIST') throw e;
  console.error('automatic: blocked (another programmatic update owns delivery; inspect the lock before retrying)');
  process.exit(1);
}
let cwd = root;
const run = (cmd, args, timeout = 600000) => measurement.sync(`${cmd}:${args[0] === '--test' ? 'tests' : args[0]}`, () => execFileSync(cmd, args, {
  cwd, encoding: 'utf8', maxBuffer: 64 << 20, timeout,
  env: { ...process.env, TIBO_MEASUREMENTS_DIR: measurement.directory, TIBO_MEASUREMENT_PARENT: measurement.receipt.id },
}));
const git = (...args) => run('git', args).trim();
const get = async (url) => measurement.async(`fetch:${new URL(url).pathname}`, async () => {
  const r = await fetch(`${url}${url.includes('?') ? '&' : '?'}fresh=${Date.now()}`, { headers: { 'cache-control': 'no-cache' }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${url}`);
  return r.text();
});
const tests = () => ['tools', 'pages', 'tools/detector'].flatMap((d) => readdirSync(join(cwd, d)).filter((f) => f.endsWith('.test.mjs')).map((f) => `${d}/${f}`));
// Before commit the build is reused only if it repeats the importer's last build
// exactly; after a rebase it always runs again.
const checks = (main, { fresh = false } = {}) => {
  console.log(buildOnce(cwd, () => run('node', ['build.mjs']), measurement, { fresh }));
  for (const args of [['tools/check-quotes.mjs', `.cache/${main.slice(0, -3)}/assets`], ['check-middleware.mjs'], ['--test', ...tests()]]) console.log(run('node', args));
  git('diff', '--check');
};
let clean = false;
let worktree;
// Failures of a push that never landed carry into the next delivery's checkpoint,
// so repeated push failures reach the watchdog's recovery limit.
let carriedFailures = [];
// Post-push verification only: CI subscription (idempotent per commit), the
// existing Git deployment, canonical production and every published page.
// Never imports, pushes or creates a deployment.
async function verify(sha, main, resumedFrom = null) {
  const ci = await measurement.async('ci-subscribe', () => fetch(webhook, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `ci-${sha}` },
    body: JSON.stringify({ id: `ci-${sha}`, type: 'ci.subscribe', sha }), signal: AbortSignal.timeout(45000), // can queue behind a watchdog run
  }));
  if (!ci.ok) throw new Error(`CI subscription delivery failed: HTTP ${ci.status}`);
  // Observe the existing Git integration; never trigger a duplicate deployment.
  const deadline = Date.now() + 10 * 60 * 1000;
  let live = false;
  let deployment;
  await measurement.async('deployment-and-canonical-live', async () => {
    while (Date.now() < deadline) {
      const statuses = JSON.parse(run('gh', ['api', `repos/pc-style/tibodog-wiki/commits/${sha}/status`]));
      deployment = statuses.statuses.find((s) => /vercel/i.test(s.context));
      if (deployment?.state === 'failure' || deployment?.state === 'error') throw new Error(`Git deployment failed: ${deployment.target_url}`);
      const api = JSON.parse(await get('https://www.tibodog.wiki/api/index.json'));
      if (deployment?.state === 'success' && api.meta.wiki.commit === sha.slice(0, 7) && api.meta.build.main === main) { live = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 15000));
    }
    if (!live) throw new Error('Pushed, but production readiness/live verification timed out');
  });
  git('fetch', '--quiet', 'origin', 'main');
  if (git('rev-parse', 'origin/main') !== sha) throw new Error('origin/main advanced during delivery; recheck latest deployment');
  // Compare every published Markdown page, not just a status endpoint.
  const pages = [];
  const walk = (dir) => { for (const f of readdirSync(join(cwd, 'dist', dir), { withFileTypes: true })) { const p = join(dir, f.name); if (f.isDirectory()) walk(p); else if (p.endsWith('.md')) pages.push(p); } };
  walk('');
  // Only the labelled wiki-deployment times differ between local
  // and Vercel builds. Publication, research and measurement dates stay exact.
  const normalized = (s) => s.replace(/(\| Wiki last updated \| \*\*)[^*\n]+(\*\*)/g, '$1BUILD_TIME$2')
    .replace(/(^Source page: [^\n]+ · Wiki updated )[^\n]+(?= · Game version )/gm, '$1BUILD_TIME')
    .replace(/(\), wiki updated )[^|\n]+(?= \|)/g, '$1BUILD_TIME');
  await measurement.async('all-published-pages', async () => {
    for (let i = 0; i < pages.length; i += 8) await Promise.all(pages.slice(i, i + 8).map(async (p) => {
      const text = await get(`https://www.tibodog.wiki/${p}`);
      if (normalized(text) !== normalized(readFileSync(join(cwd, 'dist', p), 'utf8'))) throw new Error(`Live page differs: ${p}`);
    }));
  });
  const versions = await get('https://www.tibodog.wiki/versions');
  if (versions.includes('Not reviewed yet')) throw new Error('Live history still contains an unreviewed build');
  const receipt = { main, sha, ...(resumedFrom ? { resumedFrom } : {}), commit: `https://github.com/pc-style/tibodog-wiki/commit/${sha}`, deployment: deployment.target_url, pages: pages.length, checkedAt: new Date().toISOString() };
  writeFileSync(join(root, '.amp/detector/automatic-receipt.json'), JSON.stringify(receipt, null, 2));
  console.log(`automatic: shipped ${JSON.stringify(receipt)}`);
  rmSync(checkpointFile, { force: true });
}

// Finish a delivery whose push already happened. A newer origin/main supersedes
// it (its own delivery owns production); an interrupted push that never landed
// is dropped. A recorded push missing from origin/main keeps its checkpoint.
async function resume(checkpoint) {
  const landed = git('rev-parse', 'origin/main') === checkpoint.sha;
  if (!landed) {
    const ancestor = (() => { try { git('merge-base', '--is-ancestor', checkpoint.sha, 'origin/main'); return true; } catch { return false; } })();
    if (!ancestor && checkpoint.state === 'pushed') throw new Error(`Pushed ${checkpoint.sha} is not on origin/main; inspect history before any retry`);
    if (!ancestor) carriedFailures = checkpoint.failures ?? [];
    measurement.receipt.closedCheckpoint = { ...checkpoint, outcome: ancestor ? 'superseded' : 'not-landed' };
    measurement.persist();
    rmSync(checkpointFile, { force: true });
    console.log(ancestor ? `automatic: superseded: origin/main advanced past pushed ${checkpoint.sha}; the newer delivery owns production`
      : `automatic: interrupted push of ${checkpoint.sha} never landed; continuing`);
    return;
  }
  // The push landed even if the process died before recording it.
  if (checkpoint.state !== 'pushed') saveCheckpoint({ ...checkpoint, state: 'pushed' });
  measurement.receipt.resumedFrom = checkpoint.receipt;
  Object.assign(measurement.receipt, { newMain: checkpoint.main, shippedSha: checkpoint.sha });
  measurement.persist();
  const reuse = checkpoint.worktree && existsSync(join(checkpoint.worktree, 'dist')) && (() => {
    try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkpoint.worktree, encoding: 'utf8' }).trim() === checkpoint.sha; } catch { return false; }
  })();
  if (reuse) worktree = checkpoint.worktree;
  else {
    worktree = mkdtempSync(join(tmpdir(), 'tibodog-auto-'));
    git('worktree', 'add', '--detach', worktree, checkpoint.sha);
    saveCheckpoint({ ...readCheckpoint(), worktree }); // the next resume reuses it instead of leaking another
    symlinkSync(join(root, 'node_modules'), join(worktree, 'node_modules'), 'dir');
    mkdirSync(join(root, '.cache'), { recursive: true });
    symlinkSync(join(root, '.cache'), join(worktree, '.cache'), 'dir');
  }
  cwd = worktree;
  if (!reuse) console.log(run('node', ['build.mjs']));
  await verify(checkpoint.sha, checkpoint.main, checkpoint.receipt);
  removeWorktree();
}

function removeWorktree() {
  // Git counts ignored symlinks as untracked worktree content. Unlink only
  // these two owned links, never their shared targets or another checkout.
  unlinkSync(join(worktree, 'node_modules'));
  unlinkSync(join(worktree, '.cache'));
  cwd = root;
  git('worktree', 'remove', worktree);
  worktree = undefined;
}

try {
  if (git('status', '--porcelain')) throw new Error('Host has concurrent changes; preserved them, no automatic fetch/rebase');
  git('fetch', '--quiet', 'origin', 'main');
  const checkpoint = readCheckpoint();
  if (checkpoint) {
    console.log(`automatic: resuming post-push verification of ${checkpoint.sha}`);
    await resume(checkpoint);
    git('fetch', '--quiet', 'origin', 'main');
  }
  if (resumeOnly) {
    if (!checkpoint) console.log('automatic: no pushed delivery to resume');
    clean = true;
  } else {
    const documented = JSON.parse(git('show', 'origin/main:data/build.json'));
    const html = await get('https://tibo.dog/');
    let main = html.match(/assets\/(main-[A-Za-z0-9_-]{8}\.js)/)?.[1];
    if (!main) throw new Error('Game entry parse failed');
    console.log(`automatic: target ${main}`);
    Object.assign(measurement.receipt, { oldMain: documented.main, newMain: main });
    measurement.persist();
    const history = JSON.parse(git('show', 'origin/main:data/builds.json'));
    if (process.env.TIBO_RETRY_MAIN && main !== process.env.TIBO_RETRY_MAIN) {
      // A dependency retry is for one target; a newer build has its own event.
      console.log(`automatic: superseded retry for ${process.env.TIBO_RETRY_MAIN}; the game now serves ${main}`);
      clean = true;
    } else if (main === documented.main && history.every((b) => b.status === 'reviewed')) {
      const api = JSON.parse(await get('https://www.tibodog.wiki/api/index.json'));
      if (api.meta.wiki.commit !== git('rev-parse', 'origin/main').slice(0, 7)) throw new Error('Reviewed revision not live yet; inspect existing Git deployment');
      console.log(`automatic: up-to-date ${main}`);
      clean = true;
    } else {
      worktree = mkdtempSync(join(tmpdir(), 'tibodog-auto-'));
      git('worktree', 'add', '--detach', worktree, 'origin/main');
      cwd = worktree;
      symlinkSync(join(root, 'node_modules'), join(cwd, 'node_modules'), 'dir');
      mkdirSync(join(root, '.cache'), { recursive: true });
      symlinkSync(join(root, '.cache'), join(cwd, '.cache'), 'dir');
      // Archive readiness recovery can legitimately take ~17 minutes for a large
      // release; it must reach its own exit 75 instead of being killed.
      const output = run('node', ['tools/update.mjs', '--apply', '--auto'], 25 * 60 * 1000);
      console.log(output);
      const mirrored = output.match(/^documented: \S+ +live: (main-[A-Za-z0-9_-]{8}\.js)$/m)?.[1] ?? main;
      if (mirrored !== main) console.log(`automatic: target ${mirrored}`);
      if (process.env.TIBO_RETRY_MAIN && mirrored !== process.env.TIBO_RETRY_MAIN) {
        // The game moved on between detection and import; that build has its own event.
        console.log(`automatic: superseded retry for ${process.env.TIBO_RETRY_MAIN}; imported ${mirrored} is left to its own event`);
        clean = true;
      } else if (!/^status: (identical|numeric|journal-only|up-to-date)$/m.test(output)) {
        console.log(`automatic: needs-review; preserved ${worktree}; report .cache/${main.slice(0, -3)}/report.md`);
        process.exitCode = 20;
      } else {
        // Detection and mirroring are separate requests; the game may release
        // again between them. Every gate and receipt must use the imported build.
        main = JSON.parse(readFileSync(join(cwd, 'data/build.json'), 'utf8')).main;
        if (!/^main-[A-Za-z0-9_-]{8}\.js$/.test(main)) throw new Error('Invalid imported build metadata');
        measurement.receipt.newMain = main;
        measurement.persist();
        checks(main);
        git('add', 'data', 'pages', 'public/icons', 'paths.js');
        git('commit', '-m', `Update game data automatically: ${main}`, '-m', 'Automatic validated update; no model review.\n\nAmp-Thread-ID: T-41922f7d-7aa9-47ea-9612-ef6df9b9f21a');
        git('fetch', '--quiet', 'origin', 'main');
        git('rebase', 'origin/main');
        // A second updater may have changed the documented build. Never merge two releases.
        const remoteBuild = JSON.parse(git('show', 'origin/main:data/build.json'));
        if (remoteBuild.main !== documented.main) throw new Error('Concurrent updater changed the baseline; do not push');
        checks(main, { fresh: true });
        const sha = git('rev-parse', 'HEAD');
        measurement.receipt.shippedSha = sha;
        measurement.persist();
        // Written before the push so a crash in between is resolved from origin/main, never by pushing again.
        saveCheckpoint({ sha, main, worktree, receipt: measurement.receipt.id, state: 'pushing', createdAt: new Date().toISOString(), failures: carriedFailures });
        git('push', 'origin', 'HEAD:main');
        saveCheckpoint({ ...readCheckpoint(), state: 'pushed', pushedAt: new Date().toISOString() });
        await verify(sha, main);
        clean = true;
      }
    }
  }
} catch (e) {
  const pushed = readCheckpoint();
  if (pushed?.state === 'pushing') {
    // The push itself failed or was interrupted; the next run checks whether it landed.
    pushed.failures.push({ at: new Date().toISOString(), receipt: measurement.receipt.id, error: String(e.message).slice(0, 500) });
    saveCheckpoint(pushed);
  }
  if (pushed?.state === 'pushed') {
    // Keep every original failure; recovery verifies this commit, it never redelivers.
    pushed.failures.push({ at: new Date().toISOString(), receipt: measurement.receipt.id, error: String(e.message).slice(0, 500) });
    saveCheckpoint(pushed);
    console.error(`automatic: blocked: ${e.message}; pushed ${pushed.sha}: the next run or --resume verifies it without importing, pushing or deploying again${worktree ? `; preserved ${worktree}` : ''}`);
    process.exitCode = 1;
  } else if (e.status === 75) {
    console.error("automatic: dependency-timeout: the new build's archive is still not ready; nothing written");
    process.exitCode = 75;
  } else {
    console.error(`automatic: blocked: ${e.message}${worktree ? `; preserved ${worktree}` : ''}`);
    process.exitCode = 1;
  }
} finally {
  try {
    // A dependency timeout wrote nothing, so its worktree holds no evidence.
    if (worktree && (clean || process.exitCode === 75)) removeWorktree();
  } finally {
    rmSync(lock, { recursive: true });
    measurement.finish(clean ? 'complete' : { 20: 'needs-review', 75: 'dependency-timeout' }[process.exitCode] ?? 'failed', { exitCode: process.exitCode ?? 0 });
  }
}
