import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { zlibSync, zipSync, type Zippable } from 'fflate';

/**
 * The demo's sample repository (`/demo`, F48): `tools/fixture-repo` (acme/platform on `docs/deploy-guide` with the
 * Changes board's uncommitted changes, the repository every design board shows) made with git at build time and zipped
 * with its `.git`, so the browser unpacks a real repository into its storage (`src/repo/demo.ts`) and the demo runs on
 * the real services, offline, with nothing sent anywhere.
 *
 * The web build is reproducible (F58, `pnpm check:web-reproducible`, `pnpm verify:web`), so the zip's bytes depend only
 * on the fixture and this file: not on the machine, its time zone, its git config or its git version. git makes the
 * fixture (its object ids are fixed); this file writes the `.git` the browser gets: one pack without deltas compressed
 * with fflate, `packed-refs`, a version 2 index without file times (git and the browser compare the files' contents once),
 * and a config of known keys.
 *
 * The zip is `apps/web/.demo/demo-platform.zip` (git-ignored), imported by the page with `?url` (a hashed asset). It is
 * made again only when the fixture or this file change (their hash is in `.demo/stamp`).
 */

const WEB_DIR = fileURLToPath(new URL('.', import.meta.url));
const FIXTURE_DIR = fileURLToPath(new URL('../../tools/fixture-repo/', import.meta.url));
const THIS_FILE = fileURLToPath(import.meta.url);
export const DEMO_DIR = join(WEB_DIR, '.demo');
export const DEMO_ZIP = join(DEMO_DIR, 'demo-platform.zip');
/** The folder the zip holds: the repository's name. */
export const DEMO_REPO_FOLDER = 'platform';
/** The remote the demo shows (never contacted: the demo's repo worker refuses every remote operation). */
export const DEMO_ORIGIN_URL = 'https://github.com/acme/platform.git';
/**
 * One time for every entry, so the same repository gives the same zip. Made from local fields: zip stores local time
 * (fflate reads `getHours()` and so on), so this is 2026-01-01 00:00 in the zip in every time zone.
 */
const zipTime = (): Date => new Date(2026, 0, 1);
/** Config the machine's git may write on `git init` (Windows, macOS) or the fixture adds for Windows: not the demo's. */
const MACHINE_CONFIG = new Set(['core.ignorecase', 'core.symlinks', 'core.longpaths', 'core.precomposeunicode', 'core.filemode', 'remote.origin.url']);

/**
 * git without the machine's config: a global or system config cannot change what the fixture becomes. The global one is
 * an empty file of the build's own (Git for Windows and git elsewhere name the null device differently).
 */
let gitEnv: NodeJS.ProcessEnv = {};
const gitEnvIn = (tmp: string): NodeJS.ProcessEnv => {
  const empty = join(tmp, 'empty.gitconfig');
  writeFileSync(empty, '');
  return { ...process.env, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C', LANG: 'C' };
};

const filesBelow = (dir: string, skip?: string): string[] => {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (name === skip) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(`${name}/`, ...filesBelow(full).map((p) => `${name}/${p}`));
    else out.push(name);
  }
  return out;
};

function sourceHash(): string {
  const h = createHash('sha256').update(readFileSync(THIS_FILE));
  for (const p of filesBelow(FIXTURE_DIR)) if (!p.endsWith('/')) h.update(p).update(readFileSync(join(FIXTURE_DIR, p)));
  return h.digest('hex');
}

function git(cwd: string, args: readonly string[], input?: Buffer): Buffer {
  const r = spawnSync('git', ['-c', 'core.hooksPath=.no-hooks', '-c', 'gc.auto=0', ...args], { cwd, env: gitEnv, input, maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error(`[web demo] git ${args.join(' ')} failed: ${r.stderr?.toString() || r.error?.message}`);
  return r.stdout;
}
const lines = (b: Buffer, sep = '\n') => b.toString('utf8').split(sep).filter(Boolean);

const PACK_TYPES: Record<string, number> = { commit: 1, tree: 2, blob: 3, tag: 4 };

/**
 * Every object the refs reach, and the index's blobs (a staged file is in no commit yet), as one pack without deltas
 * and its version 2 index: two files for the browser to write instead of hundreds, and bytes that depend on fflate (in
 * the lockfile), not on git's delta search or zlib.
 */
function packFiles(repo: string): Map<string, Uint8Array> {
  const ids = new Set<string>();
  for (const l of lines(git(repo, ['rev-list', '--objects', '--all']))) ids.add(l.slice(0, 40));
  for (const l of lines(git(repo, ['ls-files', '--stage', '-z']), '\0')) ids.add(l.split(' ')[1]!);
  const sorted = [...ids].sort();
  const out = git(repo, ['cat-file', '--batch'], Buffer.from(sorted.map((id) => `${id}\n`).join('')));
  const header = Buffer.alloc(12);
  header.write('PACK', 0, 'latin1');
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(sorted.length, 8);
  const parts: Buffer[] = [header];
  const offsets: number[] = [];
  const crcs: number[] = [];
  let offset = header.length;
  let at = 0;
  for (const id of sorted) {
    const nl = out.indexOf(10, at);
    const [oid, type, sizeText] = out.subarray(at, nl).toString('latin1').split(' ');
    const size = Number(sizeText);
    const kind = PACK_TYPES[type ?? ''];
    if (oid !== id || !kind || !Number.isSafeInteger(size)) throw new Error(`[web demo] git cat-file: unexpected answer for ${id}`);
    const body = out.subarray(nl + 1, nl + 1 + size);
    if (createHash('sha1').update(`${type} ${size}\0`, 'latin1').update(body).digest('hex') !== id)
      throw new Error(`[web demo] object ${id} does not hash to its id`);
    at = nl + 1 + size + 1;
    // The entry's header: type and size, 4 bits of size in the first byte, then 7 bits a byte.
    const head = [(kind << 4) | (size & 15)];
    for (let rest = Math.floor(size / 16); rest > 0; rest = Math.floor(rest / 128)) {
      head[head.length - 1]! |= 0x80;
      head.push(rest & 0x7f);
    }
    const entry = Buffer.concat([Buffer.from(head), zlibSync(body, { level: 6 })]);
    offsets.push(offset);
    crcs.push(crc32(entry));
    parts.push(entry);
    offset += entry.length;
  }
  const packBody = Buffer.concat(parts);
  const packSum = createHash('sha1').update(packBody).digest();
  const pack = Buffer.concat([packBody, packSum]);
  const fanout = Buffer.alloc(256 * 4);
  for (let b = 0, n = 0; b < 256; b++) {
    while (n < sorted.length && parseInt(sorted[n]!.slice(0, 2), 16) <= b) n++;
    fanout.writeUInt32BE(n, b * 4);
  }
  const u32s = (values: readonly number[]) => {
    const buf = Buffer.alloc(values.length * 4);
    values.forEach((v, i) => buf.writeUInt32BE(v >>> 0, i * 4));
    return buf;
  };
  if (offset >= 2 ** 31) throw new Error('[web demo] the pack is too large for 32-bit offsets');
  const idxBody = Buffer.concat([
    Buffer.from([0xff, 0x74, 0x4f, 0x63, 0, 0, 0, 2]),
    fanout,
    ...sorted.map((id) => Buffer.from(id, 'hex')),
    u32s(crcs),
    u32s(offsets),
    packSum,
  ]);
  const idx = Buffer.concat([idxBody, createHash('sha1').update(idxBody).digest()]);
  const name = `.git/objects/pack/pack-${packSum.toString('hex')}`;
  return new Map([
    [`${name}.pack`, pack],
    [`${name}.idx`, idx],
  ]);
}

/** The index as git would write it (version 2, no extensions), without file times, sizes or inodes. */
function indexFile(repo: string): Uint8Array {
  const entries = lines(git(repo, ['ls-files', '--stage', '-z']), '\0').map((l) => {
    const tab = l.indexOf('\t');
    const [mode, oid, stage] = l.slice(0, tab).split(' ');
    return { mode: parseInt(mode!, 8), oid: oid!, stage: Number(stage), name: Buffer.from(l.slice(tab + 1), 'utf8') };
  });
  const parts: Buffer[] = [];
  const header = Buffer.alloc(12);
  header.write('DIRC', 0, 'latin1');
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(entries.length, 8);
  parts.push(header);
  for (const e of entries) {
    const b = Buffer.alloc(Math.ceil((62 + e.name.length + 1) / 8) * 8);
    b.writeUInt32BE(e.mode, 24);
    Buffer.from(e.oid, 'hex').copy(b, 40);
    b.writeUInt16BE((e.stage << 12) | Math.min(e.name.length, 0xfff), 60);
    e.name.copy(b, 62);
    parts.push(b);
  }
  const body = Buffer.concat(parts);
  return Buffer.concat([body, createHash('sha1').update(body).digest()]);
}

/** `.git/config` from the repository's own keys, in its order, without the machine's. */
function configFile(repo: string): string {
  const sections = new Map<string, string[]>();
  const add = (key: string, value: string) => {
    const first = key.indexOf('.');
    const last = key.lastIndexOf('.');
    const head = first === last ? `[${key.slice(0, first)}]` : `[${key.slice(0, first)} "${key.slice(first + 1, last).replace(/["\\]/g, '\\$&')}"]`;
    const list = sections.get(head) ?? [];
    list.push(`\t${key.slice(last + 1)} = ${/^[\w./:@+*-]*$/.test(value) ? value : `"${value.replace(/["\\]/g, '\\$&')}"`}`);
    sections.set(head, list);
  };
  for (const entry of lines(git(repo, ['config', '--local', '--list', '-z']), '\0')) {
    const nl = entry.indexOf('\n');
    const key = nl < 0 ? entry : entry.slice(0, nl);
    if (!MACHINE_CONFIG.has(key)) add(key, nl < 0 ? 'true' : entry.slice(nl + 1));
    // The browser has no executable bit, and the remote is only a name in the demo.
    else if (key === 'core.filemode') add(key, 'false');
    else if (key === 'remote.origin.url') add(key, DEMO_ORIGIN_URL);
  }
  return [...sections].map(([head, list]) => `${head}\n${list.join('\n')}\n`).join('');
}

/** The refs: symbolic ones as files (`HEAD`, `refs/remotes/origin/HEAD`), the rest in `packed-refs`. */
function refFiles(repo: string): Map<string, string> {
  const files = new Map<string, string>();
  files.set('.git/HEAD', `ref: ${git(repo, ['symbolic-ref', 'HEAD']).toString('utf8').trim()}\n`);
  let packed = '# pack-refs with: sorted \n';
  for (const l of lines(git(repo, ['for-each-ref', '--format=%(objectname) %(refname) %(symref)']))) {
    const [oid, name, symref] = l.split(' ');
    if (symref) files.set(`.git/${name}`, `ref: ${symref}\n`);
    else packed += `${oid} ${name}\n`;
  }
  files.set('.git/packed-refs', packed);
  return files;
}

/** The demo repository's zip: the fixture's working tree and the `.git` this file writes. */
export function buildDemoRepoZip(): Uint8Array {
  const work = mkdtempSync(join(tmpdir(), 'gitedit-demo-'));
  const tmp = join(work, 'fixture');
  const mtime = zipTime();
  try {
    gitEnv = gitEnvIn(work);
    const r = spawnSync(process.execPath, [join(FIXTURE_DIR, 'create.mjs'), tmp, '--state', 'changes', '--quiet'], { encoding: 'utf8', env: gitEnv });
    if (r.status !== 0) throw new Error(`[web demo] tools/fixture-repo/create.mjs failed: ${r.stderr || r.error?.message}`);
    const repo = join(tmp, DEMO_REPO_FOLDER);
    const entries = new Map<string, Uint8Array | null>();
    for (const p of filesBelow(repo, '.git')) entries.set(p, p.endsWith('/') ? null : readFileSync(join(repo, p)));
    for (const dir of ['.git/', '.git/objects/', '.git/objects/info/', '.git/objects/pack/', '.git/refs/', '.git/refs/heads/', '.git/refs/tags/'])
      entries.set(dir, null);
    for (const [p, text] of refFiles(repo)) entries.set(p, Buffer.from(text, 'utf8'));
    entries.set('.git/config', Buffer.from(configFile(repo), 'utf8'));
    entries.set('.git/index', indexFile(repo));
    for (const [p, bytes] of packFiles(repo)) entries.set(p, bytes);
    // Folders of the refs and objects written above (a folder added here is visited too, and has its parents already).
    for (const p of entries.keys())
      for (let i = p.indexOf('/'); i >= 0 && i < p.length - 1; i = p.indexOf('/', i + 1))
        if (!entries.has(p.slice(0, i + 1))) entries.set(p.slice(0, i + 1), null);
    const files: Zippable = {};
    for (const p of [...entries.keys()].sort()) {
      const bytes = entries.get(p);
      const name = `${DEMO_REPO_FOLDER}/${p}`;
      if (!bytes) files[name] = [new Uint8Array(), { mtime }];
      else {
        // The pack's objects are compressed already, and so are these file types.
        const stored = /\.pack$|\.(png|jpe?g|gif|webp|zip|pdf|mp4|webm)$/i.test(p);
        files[name] = [bytes, { level: stored ? 0 : 6, mtime }];
      }
    }
    return zipSync(files);
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/** Makes `.demo/demo-platform.zip` unless it is there for the current fixture and this file. Returns its path. */
export function ensureDemoRepoZip(): string {
  const stamp = join(DEMO_DIR, 'stamp');
  const hash = sourceHash();
  if (existsSync(DEMO_ZIP) && existsSync(stamp) && readFileSync(stamp, 'utf8') === hash) return DEMO_ZIP;
  const zip = buildDemoRepoZip();
  mkdirSync(DEMO_DIR, { recursive: true });
  // Two builds at once (`pnpm test:all`) each write a whole file and move it in place: the same bytes either way.
  const part = `${DEMO_ZIP}.${process.pid}.part`;
  writeFileSync(part, zip);
  renameSync(part, DEMO_ZIP);
  writeFileSync(`${stamp}.${process.pid}`, hash);
  renameSync(`${stamp}.${process.pid}`, stamp);
  return DEMO_ZIP;
}
