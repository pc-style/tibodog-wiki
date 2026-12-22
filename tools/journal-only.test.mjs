import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, copyFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { journalGraduation, journalSkeleton, prepareJournalOnly } from './journal-only.mjs';
import { extractChangelog } from './dump-changelog.mjs';
import { journalRows } from './shadow-update.mjs';

const hash = (s) => createHash('sha256').update(s).digest('hex');
const note = 'k(`balance`,o._({id:`A`,message:[`More often, not stronger.`]}))';
const oldNote = 'k(`fix`,o._({id:`OLD`,message:[`Prior note without stable id.`]}))';
const source = (next) => `function k(kind,text){return{kind,text}}function y(id,n){return{...n,id}}function g(a,b){return a.added<b.added?-1:1}var u=[${next ? '' : `{id:\`a\`,added:\`2026-11-07T23:19:38Z\`,note:()=>${note}}`}],h=[function(){return{date:\`2026-11-06\`,waves:[{version:\`111aaaa\`,lines:[${oldNote}]}]}}];u.toSorted(g).map(n=>y(n.id,n.note()));var d=[{date:\`2026-11-07\`,waves:[${next ? `{version:\`222bbbb\`,lines:[y(\`a\`,${note})]},` : ''}{version:\`000aaaa\`,lines:[k(\`ui\`,o._({id:\`UI\`,message:[\`Other dated note.\`]}))]}]},...h.map(n=>n())];`;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'journal-only-'));
  const beforeRoot = join(root, 'main-oldbuild'), afterRoot = join(root, 'main-newbuild'), evidence = join(root, 'evidence');
  mkdirSync(evidence);
  const receipt = { mode: 'shadow', status: 'complete', stages: [{ name: 'browser:new', status: 'passed' }], binding: { oldMain: 'main-oldbuild.js', newMain: 'main-newbuild.js', builds: {} }, artifacts: {} };
  const artifact = (name, value) => { const bytes = JSON.stringify(value); writeFileSync(join(evidence, name), bytes); receipt.artifacts[name] = hash(bytes); return bytes; };
  for (const [dir, next, key] of [[beforeRoot, false, 'old'], [afterRoot, true, 'new']]) {
    mkdirSync(join(dir, 'assets'), { recursive: true });
    const files = { [`main-${next ? 'new' : 'old'}build.js`]: '/* mirrored entry */', 'changelog-panel-fixture1.js': source(next).replace('2026-11-07T23:19:38Z', '2026-11-08T05:12:05Z'), 'boot-fixture1.js': 'export{}', 'sim-fixture1.js': 'export{}', 'i18n-en-content-fixture1.js': 'export{}' };
    const html = `<script src="/assets/main-${next ? 'new' : 'old'}build.js"></script><script src="/assets/changelog-panel-fixture1.js"></script><script src="/assets/boot-fixture1.js"></script><script src="/assets/sim-fixture1.js"></script><script src="/assets/i18n-en-content-fixture1.js"></script>`;
    writeFileSync(join(dir, 'index.html'), html);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, 'assets', name), text);
    const journal = extractChangelog(join(dir, 'assets'), `main-${next ? 'new' : 'old'}build.js`);
    const manifest = artifact(`${key}-manifest.json`, { main: journal.build, files: Object.entries(files).map(([name, text]) => ({ name, size: Buffer.byteLength(text), sha256: hash(text) })) });
    receipt.binding.builds[key] = { main: journal.build, journal: journal.source, htmlSha256: hash(html), manifest: { sha256: hash(JSON.stringify(JSON.parse(manifest), null, 2)) }, verifiedAssets: 5, gameCommit: '333cccc12345' };
  }
  const before = extractChangelog(join(beforeRoot, 'assets'), 'main-oldbuild.js'), after = extractChangelog(join(afterRoot, 'assets'), 'main-newbuild.js');
  for (const surface of ['panel', 'full']) artifact(`${surface}.json`, { main: after.build, surface, url: `https://tibo.dog/${surface === 'panel' ? '' : 'changelog'}`, rows: journalRows(after, '333cccc'), dates: ['2026-11-07', '2026-11-06'], expanded: ['true', 'true'] });
  const receiptFile = join(evidence, 'receipt.json');
  writeFileSync(receiptFile, JSON.stringify(receipt));
  const history = [{ main: before.build, status: 'reviewed', evidence: 'Mechanic introduced earlier, not today.' }];
  return { root, beforeRoot, afterRoot, before, after, receipt, receiptFile, history, prepare: () => prepareJournalOnly(beforeRoot, afterRoot, receiptFile, history, before) };
}

test('local CLI prepares unchanged-note graduation without approval or publishing and retains history', () => {
  const f = fixture();
  try {
    f.before.extracted = '2026-11-01'; // Extraction time is not publication time.
    const plan = f.prepare();
    assert.equal(plan.automatic, false);
    assert.deepEqual(plan.priorHistory, f.history);
    assert.deepEqual(plan.moved, [{ id: 'a', msgId: 'A', publishedAt: '2026-11-08T05:12:05Z', from: 'next', date: '2026-11-07', version: '222bbbb' }]);
    const target = join(f.root, 'checkout');
    mkdirSync(join(target, 'data'), { recursive: true });
    for (const [name, value] of Object.entries({ 'build.json': { main: f.before.build }, 'builds.json': f.history, 'changelog.json': f.before })) writeFileSync(join(target, 'data', name), JSON.stringify(value));
    writeFileSync(join(target, 'data/journal-audit.md'), 'Prior introduction evidence.\n');
    const bodies = {}, registry = {}, content = {}, texts = {};
    for (const [kind, type, primary, fields] of [
      ['weapons', 'weapon', 'allWeapons', ['name', 'desc']], ['passives', 'passive', 'passives', ['name', 'desc']],
      ['items', 'item', 'allItems', ['name', 'desc']], ['enemies', 'enemy', 'enemies', ['name']],
      ['bosses', 'boss', 'bosses', ['name', 'title', 'desc']], ['biomes', 'biome', 'biomes', ['name', 'desc']],
      ['events', 'event', 'events', ['name', 'announce']], ['dogs', 'dog', 'dogs', ['name', 'breed', 'desc']],
      ['pois', 'poi', 'pois', ['name', 'desc']], ['bot-helps', 'botHelp', 'botHelps', ['name', 'desc']],
    ]) {
      const english = Object.fromEntries(fields.map((field) => [field, `${type} ${field}`]));
      bodies[`${kind}.json`] = JSON.stringify({ kind, entries: { sample: { id: 'sample', def: {}, ...english } } });
      registry[primary] = [{ [kind === 'pois' ? 'kind' : 'id']: 'sample' }];
      texts[type] = { sample: english };
      for (const field of fields) content[`content.${type}.sample.${field}`] = [english[field]];
    }
    bodies['text/en.json'] = JSON.stringify({ locale: 'en', texts });
    bodies['index.json'] = JSON.stringify({ schema: 1, game: { version: '333cccc', commit: '333cccc12345'.padEnd(40, 'c') }, simVersion: 'fixture', locales: [{ tag: 'en', endonym: 'English', englishName: 'English', dir: 'ltr', file: 'text/en.json' }], files: Object.entries(bodies).map(([path, body]) => ({ path, bytes: Buffer.byteLength(body) })) });
    writeFileSync(join(target, 'data/registry.json'), JSON.stringify(registry));
    writeFileSync(join(target, 'data/en-content.json'), JSON.stringify(content));
    const requestFile = join(f.root, 'request.mjs'), requestSource = `const bodies=${JSON.stringify(bodies)};globalThis.fetch=async(url)=>{const path=String(url).replace('https://tibo.dog/data/v1/','');if(!Object.hasOwn(bodies,path))throw Error('Unexpected fixture URL');return new Response(bodies[path]);};`;
    writeFileSync(requestFile, requestSource);
    execFileSync('git', ['init', '-q'], { cwd: target });
    execFileSync('git', ['add', '.'], { cwd: target });
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'baseline'], { cwd: target });
    const cli = (...extra) => spawnSync(process.execPath, [new URL('./journal-only.mjs', import.meta.url).pathname, f.beforeRoot, f.afterRoot, f.receiptFile, join(f.root, 'proposal'), ...extra], { cwd: target, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: `--import=${requestFile}`, TIBO_MEASUREMENTS_DIR: join(f.root, 'measurements') } });
    assert.equal(cli('--ship').status, 1);
    assert.equal(cli().status, 0);
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: target, encoding: 'utf8' }), '');
    writeFileSync(requestFile, 'globalThis.fetch=async()=>new Response("unavailable",{status:403});');
    assert.equal(cli('--apply-local').status, 1);
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: target, encoding: 'utf8' }), '');
    writeFileSync(requestFile, requestSource);
    const apply = cli('--apply-local');
    assert.equal(apply.status, 0, apply.stderr);
    const result = JSON.parse(readFileSync(join(target, 'data/builds.json')));
    assert.deepEqual(result.slice(0, -1), f.history);
    assert.equal(result.at(-1).status, 'unreviewed');
    assert.deepEqual(JSON.parse(readFileSync(join(target, 'data/changelog.json'))), f.after);
    assert.match(readFileSync(join(target, 'data/journal-audit.md'), 'utf8'), /^Prior introduction evidence\.[\s\S]*original publication 2026-11-08T05:12:05Z; now 2026-11-07\/222bbbb/);
    assert.equal(cli('--apply-local').status, 1);

    // Exercise the owning import CLI, with only browser/network/build boundaries
    // isolated. General extraction must not run for the accepted graduation.
    for (const scenario of ['accepted', 'gate-failed', 'dirty-source', 'browser-failed', 'api-failed',
      'archive-recovered', 'archive-large', 'archive-gate-failed', 'archive-timeout', 'archive-deadline', 'archive-superseded', 'archive-late-superseded', 'archive-unparseable', 'archive-http-error',
      'archive-corrupt', 'archive-browser-failed', 'archive-api-failed', 'archive-old-missing', 'text-changed']) {
      const checkout = join(f.root, scenario);
      execFileSync('git', ['clone', '--quiet', '--local', target, checkout]);
      mkdirSync(join(checkout, 'tools/detector'), { recursive: true });
      copyFileSync(new URL('./detector/worker.mjs', import.meta.url), join(checkout, 'tools/detector/worker.mjs'));
      symlinkSync(new URL('../node_modules', import.meta.url), join(checkout, 'node_modules'), 'dir');
      // Real automatic worktrees link the host cache. The repository's ignore
      // contract must cover that symlink without hiding unrelated authored work.
      copyFileSync(new URL('../.gitignore', import.meta.url), join(checkout, '.gitignore'));
      for (const file of ['update.mjs', 'journal-only.mjs', 'same-build.mjs', 'numeric-update.mjs', 'official-data.mjs', 'update-measurements.mjs', 'build-receipt.mjs', 'dump-changelog.mjs']) copyFileSync(new URL(file, import.meta.url), join(checkout, 'tools', file));
      const shadow = readFileSync(new URL('./shadow-update.mjs', import.meta.url), 'utf8');
      const attempts = join(f.root, `attempts-${scenario}`);
      const recovery = scenario.startsWith('archive-');
      const observation = recovery ? `
        const fs=await import('node:fs'),p=await import('node:path');
        fs.mkdirSync(${JSON.stringify(attempts)},{recursive:true});
        const n=fs.readdirSync(${JSON.stringify(attempts)}).length;
        const out=p.join(${JSON.stringify(attempts)},String(n));
        fs.cpSync(${JSON.stringify(join(f.root, 'evidence'))},out,{recursive:true});
        const r=JSON.parse(fs.readFileSync(p.join(out,'receipt.json')));
        const failed=n===0||${JSON.stringify(['archive-corrupt', 'archive-browser-failed'].includes(scenario))};
        if(failed){r.status='failed';r.stages=[{name:n===0?${JSON.stringify(scenario === 'archive-old-missing' ? 'provenance:old' : 'provenance:new')}:'browser:new',status:'failed',error:'Preserved proof failure',...(n===0?{failure:{code:'ARCHIVE_NOT_READY',main:${JSON.stringify(scenario === 'archive-old-missing' ? 'main-oldbuild.js' : 'main-newbuild.js')},httpStatus:404}}:{})}];}
        fs.writeFileSync(p.join(out,'receipt.json'),JSON.stringify(r));
        console.log('shadow evidence: '+out);process.exit(failed?1:0);
      ` : `console.log('shadow evidence: ${join(f.root, 'evidence')}');process.exit(${scenario === 'browser-failed' ? 1 : 0});`;
      writeFileSync(join(checkout, 'tools/shadow-update.mjs'), `if(process.argv[1]?.endsWith('/shadow-update.mjs')){${observation}}\n` + shadow);
      writeFileSync(join(checkout, 'tools/fetch-build.mjs'), `export const ASSET=/[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\\.(?:js|css|png)/g;export const ARCHIVE='https://archive.invalid/';export async function mirror(site,main){return {files:Array.from({length:${scenario === 'archive-large' ? 400 : 1}},(_,i)=>'file-'+i),main:main??'main-newbuild.js',chunks:{boot:'boot-fixture1.js',sim:'sim-fixture1.js','i18n-en-content':'i18n-en-content-fixture1.js','death-flow':'main-newbuild.js'},dir:main?${JSON.stringify(join(f.beforeRoot, 'assets'))}:${JSON.stringify(join(f.afterRoot, 'assets'))}}}`);
      writeFileSync(join(checkout, 'tools/dump-build.mjs'), 'console.error("semantic-review-fallback");process.exit(31)');
      writeFileSync(join(checkout, 'build.mjs'), 'console.log("build passed")');
      const gateFailed = ['gate-failed', 'archive-gate-failed'].includes(scenario);
      writeFileSync(join(checkout, 'tools/check-quotes.mjs'), `process.exit(${gateFailed ? 1 : 0})`);
      writeFileSync(join(checkout, 'check-middleware.mjs'), 'console.log("middleware passed")');
      if (scenario === 'text-changed') writeFileSync(join(f.afterRoot, 'assets/changelog-panel-fixture1.js'), source(true).replace('More often, not stronger.', 'Stronger, not more often.'));
      writeFileSync(requestFile, scenario === 'api-failed' ? 'globalThis.fetch=async()=>new Response("unavailable",{status:403});' : requestSource);
      if (recovery) writeFileSync(requestFile, requestSource + `
        const fs=await import('node:fs'),original=globalThis.fetch,timer=globalThis.setTimeout;
        const {performance}=await import('node:perf_hooks'),clock=performance.now.bind(performance);
        // Realistic clocks advance by each wait and 300 ms per request, as in production.
        const realistic=${JSON.stringify(['archive-timeout', 'archive-large'].includes(scenario))};
        let offset=0;
        if(${JSON.stringify(scenario === 'archive-deadline')}||realistic)performance.now=()=>clock()+offset;
        globalThis.setTimeout=(fn,delay,...args)=>timer(()=>{if(${JSON.stringify(scenario === 'archive-deadline')})offset+=3600000;else if(realistic)offset+=delay;fn(...args);},delay===15000||(realistic&&delay<=15000)?0:delay);
        let polls=0;
        globalThis.fetch=async(url)=>{
          if(realistic&&(String(url)==='https://tibo.dog/'||String(url).startsWith('https://archive.invalid/')))offset+=300;
          if(${JSON.stringify(scenario === 'archive-unparseable')}&&String(url)==='https://tibo.dog/')return new Response('Unknown entry shape');
          if(String(url)==='https://tibo.dog/')return new Response('<script src="/assets/'+(${JSON.stringify(scenario === 'archive-superseded')}||(${JSON.stringify(scenario === 'archive-late-superseded')}&&fs.readdirSync(${JSON.stringify(attempts)}).length>1)?'main-later222.js':'main-newbuild.js')+'"></script>');
          if(String(url)==='https://archive.invalid/main-newbuild.js/manifest.json')return new Response('',{status:${JSON.stringify(scenario === 'archive-http-error')}?503:(${JSON.stringify(scenario === 'archive-timeout')}||polls++<${scenario === 'archive-large' ? 30 : 1})?404:200});
          if(${JSON.stringify(scenario === 'archive-api-failed')}&&String(url).includes('/data/v1/'))return new Response('',{status:403});
          return original(url);
        };`);
      execFileSync('git', ['add', '.'], { cwd: checkout });
      execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture boundaries'], { cwd: checkout });
      symlinkSync(f.root, join(checkout, '.cache'), 'dir');
      if (scenario === 'dirty-source') writeFileSync(join(checkout, 'draft.md'), 'Untracked authored work must block preparation.');
      const imported = spawnSync(process.execPath, ['tools/update.mjs', '--apply', '--auto'], { cwd: checkout, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: `--import=${requestFile}`, TIBO_MEASUREMENTS_DIR: join(f.root, `measure-${scenario}`) } });
      const history = JSON.parse(readFileSync(join(checkout, 'data/builds.json')));
      if (scenario === 'accepted' || gateFailed || ['archive-recovered', 'archive-large'].includes(scenario)) {
        assert.equal(imported.status, 0, imported.stderr);
        assert.match(imported.stdout, new RegExp(`status: ${gateFailed ? 'needs-review' : 'journal-only'}\\n$`));
        assert.deepEqual(history.slice(0, -1), f.history);
        assert.equal(history.at(-1).status, gateFailed ? 'unreviewed' : 'reviewed');
        assert.deepEqual(JSON.parse(readFileSync(join(checkout, 'data/registry.json'))), registry);
      } else if (scenario === 'dirty-source') {
        assert.equal(imported.status, 0, imported.stderr);
        assert.match(imported.stdout, /status: needs-review\n$/);
        assert.deepEqual(history, f.history);
        assert.equal(readFileSync(join(checkout, 'draft.md'), 'utf8'), 'Untracked authored work must block preparation.');
      } else {
        assert.notEqual(imported.status, 0);
        assert.match(imported.stderr, recovery && !['archive-api-failed', 'archive-old-missing'].includes(scenario)
          ? /Archive (still unavailable|readiness|recovery)/ : /semantic-review-fallback/);
        assert.deepEqual(history, f.history);
        assert.doesNotMatch(imported.stdout, /status: journal-only/);
      }
      const measured = JSON.parse(readFileSync(join(f.root, `measure-${scenario}`, 'report.json'))).records.find((r) => r.lane === 'import');
      assert.equal(measured.status, ['accepted', 'archive-recovered', 'archive-large'].includes(scenario) ? 'journal-only' : gateFailed || scenario === 'dirty-source' ? 'needs-review' : scenario === 'archive-timeout' ? 'dependency-timeout' : 'failed');
      // Only an unready archive is a retryable dependency; every other stop stays an ordinary failure.
      if (scenario === 'archive-timeout') assert.match(imported.stdout, /status: dependency-timeout\n$/);
      if (imported.status !== 0) assert.equal(imported.status, scenario === 'archive-timeout' ? 75 : 1);
      if (['accepted', 'archive-recovered', 'archive-large'].includes(scenario)) assert.equal(measured.journalFastPath.status, 'journal-only');
      if (recovery) {
        assert.equal(measured.journalAttempts.length, ['archive-recovered', 'archive-large', 'archive-gate-failed', 'archive-corrupt', 'archive-browser-failed', 'archive-api-failed', 'archive-late-superseded'].includes(scenario) ? 2 : 1);
        const first = JSON.parse(readFileSync(join(attempts, '0/receipt.json')));
        assert.equal(first.status, 'failed', 'Recovery must not overwrite the original failure');
        if (scenario === 'archive-old-missing') assert.equal(measured.archiveRecovery, undefined);
        else {
          const observed = measured.archiveRecovery;
          assert.equal(observed.target, 'main-newbuild.js');
          assert.equal(observed.status, ['archive-recovered', 'archive-large', 'archive-gate-failed', 'archive-api-failed'].includes(scenario) ? 'complete'
            : scenario === 'archive-timeout' ? 'exhausted' : scenario.includes('superseded') || scenario === 'archive-unparseable' ? 'superseded' : 'failed');
          // Waits plus request time exceed 12 x 15 s; an unready archive is still exhausted, not expired.
          if (scenario === 'archive-timeout') assert.equal(observed.observations.filter((o) => o.surface === 'manifest').length, 12);
          // 400 files need 12 detector checks; the window must outlast them instead of a fixed 3 minutes.
          if (scenario === 'archive-large') assert.deepEqual([observed.polls, observed.observations.filter((o) => o.surface === 'manifest').length], [56, 31]);
          if (scenario === 'archive-deadline') assert.equal(observed.observations.filter((o) => o.surface === 'manifest').length, 0);
        }
      }
    }
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('graduation preserves publication independently of valid official grouping dates', () => {
  const f = fixture();
  try {
    for (const publishedAt of ['2026-11-07T23:19:38Z', '2026-11-08T00:00:00Z', '2026-11-08T05:12:05Z']) {
      const before = structuredClone(f.before);
      before.unreleased[0].added = publishedAt;
      assert.equal(journalGraduation(before, f.after)[0].publishedAt, publishedAt);
      assert.equal(journalGraduation(before, f.after)[0].date, '2026-11-07');
    }
    for (const date of [null, '', 'Nov 7', '2026-02-30', '2026-13-07', '2026-11-07T00:00:00Z']) {
      const after = structuredClone(f.after);
      after.days[0].date = date;
      assert.throws(() => journalGraduation(f.before, after));
    }
    for (const added of [undefined, '', 'invalid', '2026-11-08']) {
      const before = structuredClone(f.before);
      before.unreleased[0].added = added;
      assert.throws(() => journalGraduation(before, f.after));
    }
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('near misses retain semantic review and cannot hide missing/duplicate notes or publication changes', () => {
  const f = fixture();
  try {
    for (const mutate of [
      (j) => { j.days[0].waves[0].lines[0].text = 'Stronger, not more often.'; },
      (j) => { j.days[0].waves[0].lines[0].kind = 'fix'; },
      (j) => { j.days[0].waves[0].lines[0].id = 'different'; },
      (j) => { j.days[0].waves[0].lines[0].msgId = 'different'; },
      (j) => { j.days[0].waves[0].lines[0].about = { kind: 'weapon', id: 'peeler' }; },
      (j) => { j.days[0].waves[0].lines[0].added = '2026-11-08T05:12:06Z'; },
      (j) => { j.days[0].date = '2026-11-08'; },
      (j) => { j.days[1].waves[0].lines = []; },
      (j) => { j.days[1].waves[0].lines.push(j.days[0].waves[0].lines[0]); },
      (j) => { j.days[1].waves[0].version = 'other'; },
    ]) {
      const after = structuredClone(f.after); mutate(after);
      assert.throws(() => journalGraduation(f.before, after));
    }
    const twoBefore = structuredClone(f.before), twoAfter = structuredClone(f.after);
    twoBefore.unreleased.push({ ...twoBefore.unreleased[0], id: 'b', msgId: 'B', added: '2026-11-07T23:19:39Z' });
    const { added, ...second } = twoBefore.unreleased[1];
    twoAfter.days[0].waves[0].lines.push(second);
    assert.equal(journalGraduation(twoBefore, twoAfter).length, 2);
    twoAfter.days[0].waves[0].lines.reverse();
    assert.throws(() => journalGraduation(twoBefore, twoAfter), /display order/);
    f.history[0].status = 'unreviewed';
    assert.throws(f.prepare, /Unreviewed/);
    f.history[0].status = 'reviewed';
    f.receipt.status = 'failed'; writeFileSync(f.receiptFile, JSON.stringify(f.receipt));
    assert.throws(f.prepare, /browser evidence/);
    f.receipt.status = 'complete'; writeFileSync(f.receiptFile, JSON.stringify(f.receipt));
    const fullFile = join(f.root, 'evidence/full.json'), original = readFileSync(fullFile);
    const panel = readFileSync(join(f.root, 'evidence/panel.json'));
    writeFileSync(fullFile, panel);
    f.receipt.artifacts['full.json'] = hash(panel); writeFileSync(f.receiptFile, JSON.stringify(f.receipt));
    assert.throws(f.prepare, /evidence surface/);
    writeFileSync(fullFile, original);
    const full = JSON.parse(original); full.rows.pop();
    const changed = JSON.stringify(full); writeFileSync(fullFile, changed);
    f.receipt.artifacts['full.json'] = hash(changed); writeFileSync(f.receiptFile, JSON.stringify(f.receipt));
    assert.throws(f.prepare, /Ordered journal/);
    writeFileSync(join(f.root, 'evidence/full.json'), '{}');
    assert.throws(f.prepare, /artifact digest/);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test('source proof rejects side effects and retains renderer/helper/other-asset changes', () => {
  const f = fixture();
  try {
    for (const bad of [source(false).replace(`note:()=>${note}`, `note:()=>steal()`), source(false).replace('date:`2026-11-07`', 'get date(){return `2026-11-07`}'), source(false).replace('More often, not stronger.', 'see image-Aaaaaaaa.png')]) assert.throws(() => journalSkeleton(bad));
    assert.notEqual(journalSkeleton(source(false)), journalSkeleton(source(true) + 'changedRenderer()'));
    assert.notEqual(journalSkeleton(source(false)), journalSkeleton(source(true).replace('a.added<b.added', 'a.added>b.added')));
    assert.notEqual(journalSkeleton(source(false)), journalSkeleton(source(true).replace('o._({id:`A`', 'other._({id:`A`')));
    writeFileSync(join(f.afterRoot, 'assets/sim-fixture1.js'), 'hit(999)');
    assert.throws(f.prepare, /Non-journal/);
    writeFileSync(join(f.beforeRoot, 'assets/sim-fixture1.js'), 'hit(999)');
    assert.throws(f.prepare, /Archive asset changed/);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
