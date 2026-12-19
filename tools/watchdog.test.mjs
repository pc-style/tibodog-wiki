import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, STALE_LOCK_MS, STALE_WORKER_MS, UNDELIVERED_MS, RESUME_ATTEMPTS } from './watchdog.mjs';

const A = 'main-oldbuild.js', B = 'main-newbuild.js', C = 'main-newer123.js';
const SHA = 'c6d3797afc0bdf865b903d51b2db6bac2f68e007';
// Everything current and idle; each case changes only what it tests.
const base = (over = {}) => ({
  live: B, documented: B, unreviewed: [], originSha: SHA, production: { commit: 'c6d3797', main: B },
  owner: null, ownerState: null, service: 'running', lockAgeMs: null, checkpoint: null, jobs: [], ...over,
});
const outcome = (facts) => { const d = decide(facts); return `${d.outcome}:${d.reason}`; };

test('routine states cancel the model turn; only typed exceptions let it run', () => {
  assert.equal(outcome(base()), 'healthy:up-to-date');
  assert.equal(outcome(base({ error: 'HTTP 503: https://tibo.dog/' })), 'exception:fetch-failed', 'a fetch failure is never evidence of no change');
  // A new build with nothing in flight goes to the programmatic updater, not a worker.
  assert.equal(outcome(base({ live: C })), 'queue:programmatic');
  assert.equal(outcome(base({ unreviewed: [B] })), 'queue:programmatic');
  // A rollback is an ordinary update.
  assert.equal(outcome(base({ live: A })), 'queue:programmatic');
  // Production behind a current origin/main with nobody delivering it.
  assert.equal(outcome(base({ production: { commit: '9d3e38e', main: B } })), 'exception:deploy-lag');
  assert.equal(outcome(base({ production: { commit: 'c6d3797', main: A } })), 'exception:deploy-lag');
});

test('in-flight automatic work and its service are handled without a model', () => {
  assert.equal(outcome(base({ live: C, lockAgeMs: STALE_LOCK_MS - 1 })), 'in-progress:automatic-running');
  assert.equal(outcome(base({ live: C, lockAgeMs: STALE_LOCK_MS + 1 })), 'exception:stale-lock');
  // While the updater holds the lock the watchdog skips its own fetches.
  assert.equal(outcome(base({ lockAgeMs: 1000, error: undefined, live: undefined })), 'in-progress:automatic-running');
  const queued = { id: 'job-1', pending: true, live: null, code: null, resultAgeMs: null };
  assert.equal(outcome(base({ live: C, jobs: [queued] })), 'in-progress:job-queued');
  assert.equal(outcome(base({ live: C, jobs: [queued], service: 'stopped' })), 'start-service:service-stopped');
  // An unreadable service state is not evidence that it stopped.
  assert.equal(outcome(base({ live: C, jobs: [queued], service: 'unverified' })), 'exception:service-unverified');
  const delivering = { id: 'job-2', pending: true, live: C, code: 1, resultAgeMs: UNDELIVERED_MS - 1 };
  assert.equal(outcome(base({ live: C, jobs: [delivering] })), 'in-progress:result-delivering');
  assert.equal(outcome(base({ live: C, jobs: [{ ...delivering, resultAgeMs: UNDELIVERED_MS + 1 }] })), 'exception:result-undelivered');
});

test('an unowned escalation wakes the monitor; old escalations after a rollback do not', () => {
  const failed = { id: 'job-3', pending: false, live: C, code: 20, resultAgeMs: 60000 };
  assert.equal(outcome(base({ live: C, jobs: [failed] })), 'exception:escalation-unowned');
  assert.equal(outcome(base({ live: C, jobs: [{ ...failed, code: 75 }] })), 'exception:escalation-unowned');
  // C needed review days ago; the game moved to A and the newest job handled A.
  const later = { id: 'job-4', pending: false, live: A, code: 0, resultAgeMs: 1000 };
  assert.equal(outcome(base({ live: C, jobs: [{ ...failed, resultAgeMs: 9e8 }, later] })), 'queue:programmatic');
  // A successful earlier run for this build never blocks a retry of a newer mismatch.
  assert.equal(outcome(base({ live: C, jobs: [{ ...failed, code: 0 }] })), 'queue:programmatic');
});

test('a reserved worker is checked by state, and a pushed commit resumes before anything else', () => {
  assert.equal(outcome(base({ live: C, owner: 'T-x', ownerState: 'running', ownerAgeMs: STALE_WORKER_MS - 1 })), 'in-progress:worker-running');
  assert.equal(outcome(base({ live: C, owner: 'T-x', ownerState: 'running', ownerAgeMs: STALE_WORKER_MS + 1 })), 'exception:worker-stale');
  for (const state of ['idle', 'error', 'awaiting-approval', 'unknown']) assert.equal(outcome(base({ live: C, owner: 'T-x', ownerState: state })), 'exception:worker-stopped');
  assert.equal(outcome(base({ owner: 'T-x', ownerState: 'idle' })), 'exception:stale-owner');
  // The queue pauses while a worker owns delivery, so a queued job cannot hide a stopped worker.
  assert.equal(outcome(base({ live: C, owner: 'T-x', ownerState: 'error', jobs: [{ id: 'j', pending: true, resultAgeMs: null }] })), 'exception:worker-stopped');
  const checkpoint = { sha: SHA, main: C, failures: [{ error: 'CI subscription delivery failed: HTTP 404' }] };
  assert.equal(outcome(base({ live: C, documented: C, checkpoint })), 'queue:post-push-resume');
  const exhausted = { ...checkpoint, failures: Array.from({ length: RESUME_ATTEMPTS }, () => checkpoint.failures[0]) };
  assert.equal(outcome(base({ live: C, documented: C, checkpoint: exhausted })), 'exception:post-push-recovery-exhausted');
  // A newer delivery replaced it: close the checkpoint instead of reporting stale exhaustion.
  assert.equal(outcome(base({ checkpoint: { ...exhausted, superseded: true } })), 'queue:post-push-resume');
});
