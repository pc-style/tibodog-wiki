// Skips a wiki build only when it would repeat the last successful one exactly.
// A receipt in dist/ binds that build's inputs (every worktree file outside
// generated, cache and Git directories, the Node version and the environment
// build.mjs reads) to its output (dist/ and paths.js). build.mjs deletes dist/
// first, so any build without this helper also discards the receipt.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const RECEIPT = '.build-receipt.json';
const SKIP = new Set(['.git', 'node_modules', 'dist', '.cache', '.vercel', '.amp/portals', '.amp/detector', '.amp/in', 'paths.js']);

function digest(root, files) {
  const h = createHash('sha256');
  for (const f of files.sort()) {
    // build.mjs copies public/ without dereferencing, so a link's target is content.
    const path = join(root, f);
    const bytes = lstatSync(path).isSymbolicLink() ? `symlink:${readlinkSync(path)}` : readFileSync(path);
    h.update(`${f}\0`).update(createHash('sha256').update(bytes).digest('hex')).update('\n');
  }
  return h.digest('hex');
}
function walk(root, dir = '', skip = SKIP, out = []) {
  for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
    const rel = dir ? `${dir}/${e.name}` : e.name;
    if (skip.has(rel)) continue;
    if (e.isDirectory()) walk(root, rel, skip, out);
    else if (e.isFile() || e.isSymbolicLink()) out.push(rel);
  }
  return out;
}
const inputs = (root) => digest(root, walk(root)) + createHash('sha256')
  .update(JSON.stringify([process.version, process.env.SITE_URL ?? null, process.env.VERCEL_GIT_COMMIT_SHA ?? null])).digest('hex');
const outputs = (root) => digest(root, [...walk(root, 'dist', new Set([`dist/${RECEIPT}`])), ...(existsSync(join(root, 'paths.js')) ? ['paths.js'] : [])]);

// Runs build() (which must run build.mjs) unless dist/ provably holds this exact build. Pass fresh for gates that
// must rebuild regardless, such as the checks after a rebase.
export function buildOnce(root, build, measurement, { fresh = false } = {}) {
  const file = join(root, 'dist', RECEIPT);
  const input = inputs(root);
  if (!fresh && existsSync(file)) {
    // An interrupted or foreign receipt is a cache miss, never an error.
    let receipt = null;
    try { receipt = JSON.parse(readFileSync(file, 'utf8')); } catch {}
    if (typeof receipt?.input === 'string' && typeof receipt.output === 'string' && receipt.input === input && receipt.output === outputs(root)) {
      measurement?.sync('build:reused', () => {});
      return `build: reused the identical build from ${receipt.builtAt} (inputs ${input.slice(0, 12)})`;
    }
  }
  rmSync(file, { force: true }); // a failed build must leave nothing to reuse
  const out = build();
  // No dist/ means nothing to reuse; the next call builds again.
  if (existsSync(join(root, 'dist'))) writeFileSync(file, JSON.stringify({ input, output: outputs(root), builtAt: new Date().toISOString() }));
  return out;
}
