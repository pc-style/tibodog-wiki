import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

// Exercise the real CLI, isolating only the external Git/network boundary.
// No fixture can push to GitHub or touch production.
function fixture(root, scenario) {
  for (const d of ['tools', 'bin', 'node_modules', '.cache', '.amp/detector']) mkdirSync(join(root, d), { recursive: true });
  copyFileSync(new URL('./auto-update.mjs', import.meta.url), join(root, 'tools/auto-update.mjs'));
  copyFileSync(new URL('./update-measurements.mjs', import.meta.url), join(root, 'tools/update-measurements.mjs'));
  copyFileSync(new URL('./build-receipt.mjs', import.meta.url), join(root, 'tools/build-receipt.mjs'));
  writeFileSync(join(root, '.amp/detector/webhook-url'), 'https://private.invalid');
  const executable = (file, body) => writeFileSync(join(root, 'bin', file), '#!/usr/bin/env node\n' + body, { mode: 0o755 });
  executable('git', `
    const fs=require('node:fs'),p=require('node:path'),a=process.argv.slice(2),root=process.env.FIXTURE_ROOT;
    fs.appendFileSync(p.join(root,'git.log'),a.join(' ')+'\\n');
    const build={main:'main-oldbuild.js'};
    if(a[0]==='status') console.log(process.env.SCENARIO==='dirty'?' M user-work':'' );
    if(a[0]==='show') console.log(JSON.stringify(a[1].endsWith('builds.json')?[{...build,status:'reviewed'}]:process.env.SCENARIO==='concurrent'&&fs.existsSync(p.join(root,'rebased'))?{main:'main-othersha.js'}:fs.existsSync(p.join(root,'pushed'))?{main:'main-newbuild.js'}:build));
    if(a[0]==='merge-base') process.exit(process.env.ANCESTOR?0:1);
    if(a[0]==='rebase')fs.writeFileSync(p.join(root,'rebased'),'yes');
    if(a[0]==='rev-parse') console.log(a[1]==='HEAD'||fs.existsSync(p.join(root,'pushed'))?'b'.repeat(40):'a'.repeat(40));
    if(a[0]==='push'){ if(process.env.PUSH_FAIL)process.exit(1); fs.writeFileSync(p.join(root,'pushed'),'yes'); if(process.env.PUSH_LOST_REPLY)process.exit(1); }
    if(a[0]==='worktree'&&a[1]==='remove') {
      if(['node_modules','.cache'].some(n=>fs.existsSync(p.join(a[2],n))))process.exit(1);
      fs.rmSync(a[2],{recursive:true});
    }
    if(a[0]==='worktree'&&a[1]==='add') {
      const dir=a[3];for(const d of ['tools/detector','pages','dist','data'])fs.mkdirSync(p.join(dir,d),{recursive:true});
      fs.writeFileSync(p.join(dir,'data/build.json'),JSON.stringify({main:process.env.SCENARIO==='raced'?'main-later222.js':'main-newbuild.js'}));
      fs.writeFileSync(p.join(dir,'dist/stats.md'),'Source page: https://www.tibodog.wiki/stats · Wiki updated 7 Nov 2026, 10:00 UTC · Game version 132\\nDamage: 23\\nMeasured: 6 Nov 2026\\n| Wiki last updated | **7 Nov 2026, 10:00 UTC** |\\n');
      fs.writeFileSync(p.join(dir,'tools/update.mjs'),process.env.SCENARIO==='archive-timeout'?"console.log('status: dependency-timeout');process.exit(75)":"console.log('documented: main-oldbuild.js  live: main-newbuild.js');console.log('status: "+(process.env.SCENARIO==='writing'?'needs-review':process.env.SCENARIO.startsWith('journal')?'journal-only':'numeric')+"')");
      fs.writeFileSync(p.join(dir,'build.mjs'),"console.log('built')");
      fs.writeFileSync(p.join(dir,'check-middleware.mjs'),"console.log('middleware OK')");
      fs.writeFileSync(p.join(dir,'tools/check-quotes.mjs'),"console.log('quotes');process.exit("+(process.env.SCENARIO.endsWith('quotes-fail')?1:0)+")");
      fs.writeFileSync(p.join(dir,'tools/gate.test.mjs'),"import{test}from'node:test';test('fixture',()=>{})");
    }
  `);
  executable('gh', `console.log(JSON.stringify({statuses:[{context:'Vercel',state:process.env.SCENARIO==='deployment-fail'?'failure':'success',target_url:'https://vercel.com/pcstyle/tibodog-wiki/deployment'}]}));`);
  writeFileSync(join(root, 'request.mjs'), `import fs from 'node:fs';globalThis.fetch=async(url)=>{
    if(String(url).startsWith('https://tibo.dog/'))return new Response('<script src="/assets/main-newbuild.js"></script>');
    if(String(url).includes('/api/index.json'))return Response.json({meta:{wiki:{commit:'bbbbbbb'},build:{main:process.env.SCENARIO==='raced'?'main-later222.js':'main-newbuild.js'}}});
    if(String(url).includes('/stats.md'))return new Response('Source page: https://www.tibodog.wiki/stats · Wiki updated 7 Nov 2026, 10:03 UTC · Game version 132\\n'+(process.env.SCENARIO==='page-mismatch'?'Damage: 14\\n':'Damage: 23\\n')+(process.env.SCENARIO==='date-mismatch'?'Measured: 7 Nov 2026\\n':'Measured: 6 Nov 2026\\n')+'| Wiki last updated | **7 Nov 2026, 10:03 UTC** |\\n');
    if(String(url)==='https://private.invalid'){
      fs.appendFileSync(process.env.FIXTURE_ROOT+'/webhook.log',String(url)+'\\n');
      return new Response(null,{status:process.env.CI_FAIL?500:202});
    }
    return new Response('reviewed');
  };`);
  return (env = {}, args = ['--ship']) => spawnSync(process.execPath, ['tools/auto-update.mjs', ...args], {
    cwd: root, encoding: 'utf8', timeout: 15000,
    env: { ...process.env, TIBO_MEASUREMENTS_DIR: join(root, 'measurements'), FIXTURE_ROOT: root, SCENARIO: scenario, NODE_OPTIONS: `--import=${join(root, 'request.mjs')}`, PATH: `${root}/bin:${process.env.PATH}`, ...env },
  });
}

test('automatic delivery publishes numeric data, live-checks it, and stops at failed gates', () => {
  for (const scenario of ['numeric', 'journal-only', 'journal-quotes-fail', 'raced', 'writing', 'dirty', 'quotes-fail', 'concurrent', 'deployment-fail', 'page-mismatch', 'date-mismatch']) {
    const root = mkdtempSync(join(tmpdir(), 'wiki-auto-test-'));
    try {
      const result = fixture(root, scenario)();
      const records = readdirSync(join(root, 'measurements')).filter((f) => f.endsWith('.json') && f !== 'report.json').map((f) => JSON.parse(readFileSync(join(root, 'measurements', f))));
      assert.equal(records.length, 1);
      const measurement = records[0];
      assert.equal(measurement.provenance, 'execution');
      assert.equal(measurement.status, ['numeric', 'journal-only', 'raced'].includes(scenario) ? 'complete' : scenario === 'writing' ? 'needs-review' : 'failed');
      assert.ok(measurement.durationMs >= 0);
      assert.ok(measurement.stages.length > 0);
      if (scenario.endsWith('quotes-fail')) assert.ok(measurement.stages.some((s) => s.name === 'node:tools/check-quotes.mjs' && s.status === 'failed'));
      if (['numeric', 'journal-only', 'raced'].includes(scenario)) assert.ok(measurement.stages.some((s) => s.name === 'all-published-pages' && s.status === 'passed'));
      if (['numeric', 'journal-only', 'raced'].includes(scenario)) {
        assert.equal(result.status, 0, result.stderr);
        const receipt = JSON.parse(readFileSync(join(root, '.amp/detector/automatic-receipt.json')));
        assert.equal(receipt.main, scenario === 'raced' ? 'main-later222.js' : 'main-newbuild.js');
        assert.equal(receipt.sha, 'b'.repeat(40));
        assert.equal(receipt.pages, 1);
      } else {
        assert.equal(result.status, scenario === 'writing' ? 20 : 1, result.stdout + result.stderr);
        assert.equal(existsSync(join(root, '.amp/detector/automatic-receipt.json')), false);
      }
      assert.equal(existsSync(join(root, 'pushed')), ['numeric', 'journal-only', 'raced', 'deployment-fail', 'page-mismatch', 'date-mismatch'].includes(scenario));
      assert.equal(existsSync(join(root, '.amp/detector/automatic.lock')), false);
      assert.equal(existsSync(join(root, 'node_modules')), true);
      assert.equal(existsSync(join(root, '.cache')), true);
      // The CLI intentionally preserves failed worktrees; dispose only these fixtures.
      const log = readFileSync(join(root, 'git.log'), 'utf8');
      const worktree = log.match(/^worktree add --detach (.+) origin\/main$/m)?.[1];
      if (worktree) rmSync(worktree, { recursive: true, force: true });
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

const lines = (root, file) => (existsSync(join(root, file)) ? readFileSync(join(root, file), 'utf8').trim().split('\n') : []);
const statuses = (root) => readdirSync(join(root, 'measurements')).filter((f) => f.endsWith('.json') && f !== 'report.json')
  .map((f) => JSON.parse(readFileSync(join(root, 'measurements', f)))).sort((a, b) => a.startedAt.localeCompare(b.startedAt)).map((r) => r.status);

test('post-push failures resume the pushed commit; missing CI capability and archive lag stop before any push', () => {
  const within = (scenario, body) => {
    const root = mkdtempSync(join(tmpdir(), 'wiki-auto-test-'));
    try { body(root, fixture(root, scenario)); } finally {
      for (const w of lines(root, 'git.log').map((l) => l.match(/^worktree add --detach (\S+)/)?.[1]).filter(Boolean)) rmSync(w, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  };
  const checkpoint = (root) => join(root, '.amp/detector/automatic-checkpoint.json');

  within('numeric', (root, run) => {
    rmSync(join(root, '.amp/detector/webhook-url'));
    const result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /CI webhook capability .* missing in this checkout; nothing imported or pushed/);
    assert.deepEqual(lines(root, 'git.log').filter((l) => /^(fetch|worktree|commit|push)/.test(l)), []);
  });

  within('numeric', (root, run) => {
    // The CI subscription fails after the push: keep the failure, never redeliver.
    const first = run({ CI_FAIL: '1' });
    assert.equal(first.status, 1, first.stderr);
    assert.match(first.stderr, /CI subscription delivery failed: HTTP 500; pushed b{40}: the next run or --resume verifies it/);
    const saved = JSON.parse(readFileSync(checkpoint(root)));
    assert.equal(saved.state, 'pushed');
    assert.equal(saved.sha, 'b'.repeat(40));
    assert.equal(saved.failures.length, 1);
    assert.equal(lines(root, 'git.log').filter((l) => l.startsWith('push')).length, 1);
    const imported = lines(root, 'git.log').filter((l) => / origin\/main$/.test(l) && l.startsWith('worktree add')).length;
    // The next queued run verifies the same commit: no import, commit, push or deployment.
    const second = run();
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /resuming post-push verification of b{40}/);
    assert.match(second.stdout, /automatic: up-to-date main-newbuild\.js/);
    const log = lines(root, 'git.log');
    assert.equal(log.filter((l) => l.startsWith('push')).length, 1);
    assert.equal(log.filter((l) => l.startsWith('commit')).length, 1);
    assert.equal(log.filter((l) => / origin\/main$/.test(l) && l.startsWith('worktree add')).length, imported);
    assert.equal(lines(root, 'webhook.log').length, 2, 'CI subscription retried with the same idempotent event');
    assert.equal(existsSync(checkpoint(root)), false);
    const receipt = JSON.parse(readFileSync(join(root, '.amp/detector/automatic-receipt.json')));
    assert.equal(receipt.sha, 'b'.repeat(40));
    assert.ok(receipt.resumedFrom);
    assert.deepEqual(statuses(root), ['failed', 'complete'], 'the original failure stays recorded');
  });

  within('archive-timeout', (root, run) => {
    const result = run();
    assert.equal(result.status, 75, result.stderr);
    assert.match(result.stderr, /dependency-timeout/);
    assert.equal(existsSync(join(root, 'pushed')), false);
    assert.equal(existsSync(checkpoint(root)), false);
    assert.deepEqual(statuses(root), ['dependency-timeout']);
    assert.ok(lines(root, 'git.log').some((l) => l.startsWith('worktree remove')), 'nothing was written, so the worktree is removed');
  });

  within('numeric', (root, run) => {
    // A push that never landed is dropped and the update runs normally next time.
    assert.equal(run({ PUSH_FAIL: '1' }).status, 1);
    assert.equal(JSON.parse(readFileSync(checkpoint(root))).state, 'pushing');
    const retry = run();
    assert.equal(retry.status, 0, retry.stderr);
    assert.match(retry.stdout, /interrupted push of b{40} never landed; continuing/);
    assert.equal(lines(root, 'git.log').filter((l) => l.startsWith('push')).length, 2);
  });

  within('numeric', (root, run) => {
    // Repeated failed pushes keep counting, so the watchdog reaches its recovery limit.
    for (let i = 1; i <= 3; i++) {
      assert.equal(run({ PUSH_FAIL: '1' }).status, 1);
      assert.equal(JSON.parse(readFileSync(checkpoint(root))).failures.length, i);
    }
  });

  within('numeric', (root, run) => {
    // A dependency retry for one build never ships a different build.
    const result = run({ TIBO_RETRY_MAIN: 'main-retried1.js' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /superseded retry for main-retried1\.js/);
    assert.equal(lines(root, 'git.log').filter((l) => /^(commit|push)/.test(l)).length, 0);
  });

  within('numeric', (root, run) => {
    // The push landed but its reply was lost: the next run counts verification failures against it.
    assert.equal(run({ PUSH_LOST_REPLY: '1' }).status, 1);
    assert.equal(JSON.parse(readFileSync(checkpoint(root))).state, 'pushing');
    assert.equal(run({ CI_FAIL: '1' }).status, 1);
    const saved = JSON.parse(readFileSync(checkpoint(root)));
    // The lost reply and the failed verification both count toward the limit.
    assert.deepEqual([saved.state, saved.failures.length], ['pushed', 2]);
    assert.equal(lines(root, 'git.log').filter((l) => l.startsWith('push')).length, 1);
  });

  within('numeric', (root, run) => {
    // Someone else's newer commit supersedes the pending verification.
    writeFileSync(checkpoint(root), JSON.stringify({ sha: 'c'.repeat(40), main: 'main-newbuild.js', state: 'pushed', failures: [{ error: 'timeout' }] }));
    const result = run({ ANCESTOR: '1' }, ['--resume']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /superseded: origin\/main advanced past pushed c{40}/);
    assert.equal(existsSync(checkpoint(root)), false);
    assert.equal(lines(root, 'git.log').filter((l) => /^(push|commit|worktree)/.test(l)).length, 0);
  });

  within('numeric', (root, run) => {
    // A recorded push that is not on origin/main keeps its checkpoint as a barrier.
    writeFileSync(checkpoint(root), JSON.stringify({ sha: 'c'.repeat(40), main: 'main-newbuild.js', state: 'pushed', failures: [] }));
    const result = run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Pushed c{40} is not on origin\/main/);
    assert.equal(JSON.parse(readFileSync(checkpoint(root))).failures.length, 1);
    assert.equal(lines(root, 'git.log').filter((l) => /^(push|commit|worktree)/.test(l)).length, 0);
  });
});
