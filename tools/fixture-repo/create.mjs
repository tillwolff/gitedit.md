#!/usr/bin/env node
// Sample git repository for GitEdit.md: development, end-to-end tests, demos and performance tests.
// It mirrors the "GitEdit MVP" design (acme/platform, branch docs/deploy-guide, the Changes,
// History, Compare and Merge scenarios). Dependency-free: node: builtins and the git CLI.
//
//   node tools/fixture-repo/create.mjs <dest> [--pages N] [--state S] [--no-edge-cases] [--all-statuses] [--force]
//
// See tools/fixture-repo/README.md.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { git, personEnv } from './lib/git.mjs';
import { at, encodeText } from './lib/util.mjs';
import { buildHistory, LOCAL_USER, CHECKOUTS, STATE_TIMES, STAGED_COMMIT_MESSAGE } from './lib/history.mjs';
import * as C from './lib/content.mjs';
import { pipelinePng } from './lib/assets.mjs';
import { ignoredFiles } from './lib/edge-cases.mjs';
import { buildManifest } from './lib/manifest.mjs';

export const GENERATOR = 'gitedit-fixture-repo';
export const STATES = ['changes', 'clean', 'merge-ready', 'merging'];

const USAGE = `Usage: node tools/fixture-repo/create.mjs <dest> [options]

Creates <dest>/platform (working clone, branch docs/deploy-guide), <dest>/remotes/acme/platform.git
(bare origin) and <dest>/manifest.json.

Options:
  --pages N          also commit N synthetic pages under docs/generated/ (NFR-02 performance test)
  --state S          working-tree state (default: changes)
                       changes      uncommitted changes as on the Changes board
                       clean        no uncommitted changes
                       merge-ready  staged changes committed ("docs: explain the deploy pipeline");
                                    merging main then gives exactly the Merge board conflicts
                       merging      merge-ready, other changes stashed, "git merge main" stopped
                                    with conflicts (MERGE_HEAD present)
  --no-edge-cases    leave out docs/style-guide/ and the other structural edge cases, so the page
                     tree matches the PageTree board exactly
  --all-statuses     also stage a renamed page and delete a page (states changes and merge-ready)
  --force            replace <dest> if it holds a fixture created by this script
  --quiet            print nothing but errors
  -h, --help         show this help
`;

export function parseArgs(argv) {
  const o = { dest: null, pages: 0, state: 'changes', edgeCases: true, allStatuses: false, force: false, quiet: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const val = () => {
      const v = a.includes('=') ? a.slice(a.indexOf('=') + 1) : argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '-h' || a === '--help') o.help = true;
    else if (a === '--pages' || a.startsWith('--pages=')) {
      o.pages = Number(val());
      if (!Number.isInteger(o.pages) || o.pages < 0) throw new Error('--pages must be a whole number >= 0');
    } else if (a === '--state' || a.startsWith('--state=')) {
      o.state = val();
      if (!STATES.includes(o.state)) throw new Error(`--state must be one of ${STATES.join(', ')}`);
    } else if (a === '--no-edge-cases') o.edgeCases = false;
    else if (a === '--all-statuses') o.allStatuses = true;
    else if (a === '--force') o.force = true;
    else if (a === '--quiet') o.quiet = true;
    else if (a.startsWith('-')) throw new Error(`unknown option ${a}`);
    else if (!o.dest) o.dest = a;
    else throw new Error(`unexpected argument ${a}`);
  }
  if (o.allStatuses && !['changes', 'merge-ready'].includes(o.state)) {
    throw new Error('--all-statuses works with --state changes or merge-ready');
  }
  return o;
}

// ---------------------------------------------------------------------------------------------

function prepareDest(dest, force) {
  const root = path.parse(dest).root;
  if (dest === root) throw new Error(`refusing to use a drive root: ${dest}`);
  if (!fs.existsSync(dest)) {
    fs.mkdirSync(dest, { recursive: true });
    return;
  }
  if (!fs.statSync(dest).isDirectory()) throw new Error(`${dest} exists and is not a folder`);
  const entries = fs.readdirSync(dest);
  if (entries.length === 0) return;
  if (!force) throw new Error(`${dest} is not empty. Pass --force to replace an earlier fixture.`);
  let ours = false;
  try {
    ours = JSON.parse(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8')).generator === GENERATOR;
  } catch {
    ours = false;
  }
  if (!ours) throw new Error(`${dest} is not empty and has no manifest.json from this script; not deleting it.`);
  fs.rmSync(dest, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.mkdirSync(dest, { recursive: true });
}

function quotePath(p) {
  if (!/^"|[\n\\"]/.test(p)) return p;
  return `"${p.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;
}

/** The whole history as one git fast-import stream (deterministic: same options, same hashes). */
function fastImportStream(history) {
  const parts = [];
  const push = (s) => parts.push(Buffer.isBuffer(s) ? s : Buffer.from(s, 'utf8'));
  const data = (buf) => {
    push(`data ${buf.length}\n`);
    push(buf);
    push('\n');
  };
  const mark = new Map();
  let next = 1;
  for (const c of history.commits) {
    const m = next++;
    mark.set(c.key, m);
    push(`commit refs/fixture/build\nmark :${m}\n`);
    push(`author ${c.author.name} <${c.author.email}> ${c.authorAt.epoch} ${c.authorAt.tz}\n`);
    push(`committer ${c.committer.name} <${c.committer.email}> ${c.committerAt.epoch} ${c.committerAt.tz}\n`);
    data(Buffer.from(c.message.endsWith('\n') ? c.message : `${c.message}\n`, 'utf8'));
    if (c.parent) push(`from :${mark.get(c.parent)}\n`);
    if (c.merge) push(`merge :${mark.get(c.merge)}\n`);
    for (const op of c.ops) {
      if (op.delete) push(`D ${quotePath(op.path)}\n`);
      else {
        push(`M 100644 inline ${quotePath(op.path)}\n`);
        data(op.data);
      }
    }
    push('\n');
  }
  for (const [name, key] of Object.entries(history.local)) push(`reset refs/heads/${name}\nfrom :${mark.get(key)}\n\n`);
  for (const [name, key] of Object.entries(history.remote)) push(`reset refs/fixture/remote/${name}\nfrom :${mark.get(key)}\n\n`);
  for (const tg of history.tags) {
    if (tg.annotated) {
      push(`tag ${tg.name}\nfrom :${mark.get(tg.target)}\n`);
      push(`tagger ${tg.tagger.name} <${tg.tagger.email}> ${tg.taggerAt.epoch} ${tg.taggerAt.tz}\n`);
      data(Buffer.from(tg.message, 'utf8'));
    } else {
      push(`reset refs/tags/${tg.name}\nfrom :${mark.get(tg.target)}\n\n`);
    }
  }
  push('done\n');
  return { stream: Buffer.concat(parts), mark };
}

/** git config file sections: [section, subsection|null, {key: value}]. */
function iniSections(sections) {
  const q = (v) => `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  return sections
    .map(([sec, sub, kv]) => {
      const head = sub === null ? `[${sec}]` : `[${sec} ${q(sub)}]`;
      return [head, ...Object.entries(kv).map(([k, v]) => `\t${k} = ${q(v)}`)].join('\n');
    })
    .join('\n')
    .concat('\n');
}

function writeFile(repoDir, rel, buf) {
  const abs = path.join(repoDir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, buf);
}

const PRE_COMMIT_HOOK = `#!/bin/sh
# Installed by tools/fixture-repo (GitEdit.md). Refuses commits that stage Markdown with
# conflict markers, so tests can check that the app runs hooks and shows their output.
if git diff --cached -U0 --diff-filter=ACMR -- '*.md' '*.markdown' | grep -qE '^\\+(<<<<<<<|>>>>>>>)( |$)'; then
  echo "pre-commit: staged Markdown still contains conflict markers." >&2
  exit 1
fi
exit 0
`;

function log(o, ...args) {
  if (!o.quiet) console.log(...args);
}

/**
 * Create the fixture.
 * @param {string} destArg destination folder
 * @param {{pages?: number, state?: string, edgeCases?: boolean, allStatuses?: boolean, force?: boolean, quiet?: boolean}} [options]
 * @returns {Promise<object>} the manifest
 */
export async function createFixture(destArg, options = {}) {
  const o = { pages: 0, state: 'changes', edgeCases: true, allStatuses: false, force: false, quiet: false, ...options };
  if (!destArg) throw new Error('missing <dest>');
  if (!STATES.includes(o.state)) throw new Error(`unknown state ${o.state}`);
  const started = Date.now();
  const timings = {};
  const lap = (name, t0) => {
    timings[name] = Date.now() - t0;
    return Date.now();
  };
  let t0 = Date.now();

  const dest = path.resolve(destArg);
  prepareDest(dest, o.force);
  t0 = lap('prepareDest', t0);
  const repoDir = path.join(dest, 'platform');
  const remoteDir = path.join(dest, 'remotes', 'acme', 'platform.git');
  fs.mkdirSync(path.dirname(remoteDir), { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  // Bare origin and working clone. The config is appended directly: one git call per setting
  // costs about 50 ms each on Windows.
  git(dest, ['init', '--quiet', '--bare', '-b', 'main', remoteDir]);
  git(dest, ['init', '--quiet', '-b', 'main', repoDir]);
  const history = buildHistory({ edgeCases: o.edgeCases, pages: o.pages });
  const remoteUrl = remoteDir.split(path.sep).join('/');
  const win = process.platform === 'win32';
  fs.appendFileSync(
    path.join(repoDir, '.git', 'config'),
    iniSections([
      ['user', null, { name: LOCAL_USER.name, email: LOCAL_USER.email }],
      ['core', null, { autocrlf: 'false', safecrlf: 'false', ...(win ? { longpaths: 'true' } : {}) }],
      ['commit', null, { gpgsign: 'false' }],
      ['tag', null, { gpgsign: 'false' }],
      ['remote', 'origin', { url: remoteUrl, fetch: '+refs/heads/*:refs/remotes/origin/*' }],
      ...Object.entries(history.upstream).map(([local, up]) => ['branch', local, { remote: 'origin', merge: `refs/heads/${up}` }]),
    ]),
  );
  if (win) fs.appendFileSync(path.join(remoteDir, 'config'), iniSections([['core', null, { longpaths: 'true' }]]));
  t0 = lap('init', t0);

  // History.
  const { stream, mark } = fastImportStream(history);
  const marksFile = path.join(repoDir, '.git', 'fixture-marks');
  git(repoDir, ['fast-import', '--quiet', '--force', '--done', `--export-marks=${marksFile}`], { input: stream });
  const shaByMark = new Map(
    fs
      .readFileSync(marksFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [m, sha] = l.split(' ');
        return [Number(m.slice(1)), sha];
      }),
  );
  fs.rmSync(marksFile);
  const shaByKey = new Map([...mark].map(([k, m]) => [k, shaByMark.get(m)]));
  t0 = lap('fastImport', t0);

  // Publish the remote state, then fetch it back like a normal clone.
  git(repoDir, ['push', '--quiet', 'origin', 'refs/fixture/remote/*:refs/heads/*', 'refs/tags/*:refs/tags/*']);
  const tmpRefs = ['refs/fixture/build', ...Object.keys(history.remote).map((b) => `refs/fixture/remote/${b}`)];
  git(repoDir, ['update-ref', '--stdin'], { input: tmpRefs.map((r) => `delete ${r}\n`).join('') });
  git(repoDir, ['fetch', '--quiet', '--tags', 'origin']);
  git(repoDir, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
  t0 = lap('remote', t0);

  // Parallel checkout (git 2.32+) roughly halves the time for large trees on Windows.
  git(repoDir, ['-c', 'checkout.workers=0', '-c', 'checkout.thresholdForParallelism=500', 'checkout', '--quiet', '--force', history.currentBranch]);
  t0 = lap('checkout', t0);

  // Working-tree state.
  const stateCommits = [];
  const reflogExtra = [];
  const me = LOCAL_USER;
  if (o.edgeCases) for (const [p, buf] of ignoredFiles()) writeFile(repoDir, p, buf);
  if (o.state !== 'clean') {
    // Changes board: staged deploy.md + pipeline.png, unstaged backend.md, untracked data-model.md.
    writeFile(repoDir, 'docs/guides/deploy.md', encodeText(C.deployPage('staged')));
    writeFile(repoDir, 'docs/guides/deploy.assets/pipeline.png', pipelinePng());
    git(repoDir, ['add', '--', 'docs/guides/deploy.md', 'docs/guides/deploy.assets/pipeline.png']);
    writeFile(repoDir, 'docs/architecture/backend.md', encodeText(C.backendPage('working')));
    writeFile(repoDir, 'docs/architecture/data-model.md', encodeText(C.dataModelPage));
  }
  if (o.state === 'merge-ready' || o.state === 'merging') {
    const when = at(STATE_TIMES.commitStaged, me.tz);
    const before = git(repoDir, ['rev-parse', 'HEAD']).trim();
    git(repoDir, ['commit', '--quiet', '--no-verify', '--signoff', '-m', STAGED_COMMIT_MESSAGE], { env: personEnv(me, when) });
    const sha = git(repoDir, ['rev-parse', 'HEAD']).trim();
    stateCommits.push({ key: 'explain-deploy-pipeline', sha });
    reflogExtra.push({ old: before, new: sha, when, msg: `commit: ${STAGED_COMMIT_MESSAGE}` });
  }
  if (o.allStatuses) {
    git(repoDir, ['mv', 'docs/adr/0002-use-postgres-for-events.md', 'docs/adr/0002-store-events-in-postgres.md']);
    fs.rmSync(path.join(repoDir, 'docs', 'guides', 'testing.md'));
  }
  if (o.state === 'merging') {
    const head = git(repoDir, ['rev-parse', 'HEAD']).trim();
    const sWhen = at(STATE_TIMES.stash, me.tz);
    git(repoDir, ['stash', 'push', '--quiet', '--include-untracked', '-m', `GitEdit.md fixture: set aside while merging main into ${history.currentBranch}`], {
      env: personEnv(me, sWhen),
    });
    reflogExtra.push({ old: head, new: head, when: sWhen, msg: 'reset: moving to HEAD' });
    const r = git(repoDir, ['merge', '--no-edit', '--no-verify', 'main'], { env: personEnv(me, at(STATE_TIMES.merge, me.tz)), allowFail: true });
    if (!fs.existsSync(path.join(repoDir, '.git', 'MERGE_HEAD'))) {
      throw new Error(`expected "git merge main" to stop with conflicts, got exit ${r.status}: ${r.stdout}${r.stderr}`);
    }
  }
  t0 = lap('state', t0);

  // Hook, and a HEAD reflog that says which branches were used recently.
  const hook = path.join(repoDir, '.git', 'hooks', 'pre-commit');
  fs.writeFileSync(hook, PRE_COMMIT_HOOK);
  fs.chmodSync(hook, 0o755);
  const tip = (b) => shaByKey.get(history.local[b]);
  const ident = `${me.name} <${me.email}>`;
  const reflog = [];
  let prev = '0'.repeat(40);
  const first = at('2026-09-23T09:00', me.tz);
  reflog.push(`${prev} ${tip('main')} ${ident} ${first.epoch} ${first.tz}\tclone: from ${remoteDir.split(path.sep).join('/')}`);
  prev = tip('main');
  for (const ch of CHECKOUTS) {
    const w = at(ch.when, me.tz);
    reflog.push(`${prev} ${tip(ch.to)} ${ident} ${w.epoch} ${w.tz}\tcheckout: moving from ${ch.from} to ${ch.to}`);
    prev = tip(ch.to);
  }
  for (const e of reflogExtra) reflog.push(`${e.old} ${e.new} ${ident} ${e.when.epoch} ${e.when.tz}\t${e.msg}`);
  fs.mkdirSync(path.join(repoDir, '.git', 'logs'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.git', 'logs', 'HEAD'), reflog.join('\n') + '\n');

  // Manifest.
  const manifest = buildManifest({
    dest,
    repoDir,
    remoteDir,
    opts: { pages: o.pages, state: o.state, edgeCases: o.edgeCases, allStatuses: o.allStatuses },
    history,
    shaByKey,
    stateCommits,
    generator: GENERATOR,
  });
  t0 = lap('manifest', t0);
  timings.total = Date.now() - started;
  manifest.timingsMs = timings;
  fs.writeFileSync(path.join(dest, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

  const cur = manifest.branches.local.find((b) => b.current);
  log(o, `GitEdit.md fixture created in ${timings.total} ms`);
  log(o, `  repo:     ${manifest.layout.repo}  (branch ${cur.name}, ahead ${cur.ahead}, behind ${cur.behind})`);
  log(o, `  origin:   ${manifest.layout.remote}`);
  log(o, `  manifest: ${posixJoin(dest, 'manifest.json')}`);
  log(o, `  state:    ${o.state}; ${manifest.workingTree.summary.treeFooter}`);
  if (o.pages) log(o, `  pages:    ${manifest.generated.pages} generated pages under docs/generated/`);
  return manifest;
}

function posixJoin(...p) {
  return path.join(...p).split(path.sep).join('/');
}

async function main() {
  let o;
  try {
    o = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`error: ${e.message}\n\n${USAGE}`);
    process.exit(2);
  }
  if (o.help || !o.dest) {
    (o.help ? console.log : console.error)(USAGE);
    process.exit(o.help ? 0 : 2);
  }
  try {
    await createFixture(o.dest, o);
  } catch (e) {
    console.error(`error: ${e.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  await main();
}

export const FIXTURE_DIR = path.dirname(fileURLToPath(import.meta.url));
