import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildOnce } from './build-receipt.mjs';

test('a build is reused only when inputs and output exactly repeat the last successful one', () => {
  const root = mkdtempSync(join(tmpdir(), 'build-receipt-'));
  try {
    for (const d of ['data', 'pages', 'tools', '.cache', 'node_modules']) mkdirSync(join(root, d));
    writeFileSync(join(root, 'data/build.json'), '{"main":"main-oldbuild.js"}');
    writeFileSync(join(root, 'pages/a.mjs'), 'export default 1');
    let builds = 0, fail = false;
    // Stands in for build.mjs: recreates dist/ and paths.js from the inputs.
    const build = () => {
      builds++;
      if (fail) throw new Error('build failed');
      rmSync(join(root, 'dist'), { recursive: true, force: true });
      mkdirSync(join(root, 'dist'));
      writeFileSync(join(root, 'dist/index.md'), `built ${builds}`);
      writeFileSync(join(root, 'paths.js'), 'export default []');
      return 'built';
    };
    const once = (opts) => buildOnce(root, build, null, opts);
    once();
    assert.match(once(), /^build: reused/);
    assert.equal(builds, 1);
    // Generated, cache and dependency directories are not inputs.
    writeFileSync(join(root, '.cache/x'), '1');
    writeFileSync(join(root, 'node_modules/x'), '1');
    assert.match(once(), /^build: reused/);
    // Any tracked or untracked source change rebuilds, even one byte.
    writeFileSync(join(root, 'data/build.json'), '{"main":"main-newbuild.js"}');
    assert.equal(once(), 'built');
    writeFileSync(join(root, 'tools/new-scenario.mjs'), '');
    assert.equal(once(), 'built');
    assert.equal(builds, 3);
    // A changed output is not the recorded build.
    writeFileSync(join(root, 'dist/index.md'), 'edited');
    assert.equal(once(), 'built');
    writeFileSync(join(root, 'paths.js'), 'export default ["/x"]');
    assert.equal(once(), 'built');
    // Gates that must rebuild regardless get a real build.
    assert.equal(once({ fresh: true }), 'built');
    assert.equal(builds, 6);
    // The environment build.mjs reads is an input.
    process.env.SITE_URL = 'https://preview.invalid';
    try { assert.equal(once(), 'built'); } finally { delete process.env.SITE_URL; }
    assert.equal(once(), 'built');
    // A failed build leaves nothing to reuse, even on unchanged inputs.
    fail = true;
    assert.throws(() => once({ fresh: true }), /build failed/);
    fail = false;
    assert.equal(once(), 'built');
    assert.equal(builds, 10);
    // An interrupted receipt write is a cache miss, not a crash.
    for (const junk of ['{"input":', 'null']) {
      writeFileSync(join(root, 'dist/.build-receipt.json'), junk);
      assert.equal(once(), 'built');
    }
    assert.match(once(), /^build: reused/);
    // A symlink copied into dist/ keeps its target, so a retargeted link rebuilds.
    mkdirSync(join(root, 'public'));
    writeFileSync(join(root, 'public/first.txt'), 'a');
    writeFileSync(join(root, 'public/second.txt'), 'b');
    symlinkSync('first.txt', join(root, 'public/current.txt'));
    assert.equal(once(), 'built');
    assert.match(once(), /^build: reused/);
    rmSync(join(root, 'public/current.txt'));
    symlinkSync('second.txt', join(root, 'public/current.txt'));
    assert.equal(once(), 'built');
    assert.equal(builds, 14);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
