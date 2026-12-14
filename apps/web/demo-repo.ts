import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync, type Zippable } from 'fflate';

/**
 * The demo's sample repository (`/demo`, F48): `tools/fixture-repo` (acme/platform on `docs/deploy-guide` with the
 * Changes board's uncommitted changes, the repository every design board shows) made with git at build time and zipped
 * with its `.git`, so the browser unpacks a real repository into its storage (`src/repo/demo.ts`) and the demo runs on
 * the real services, offline, with nothing sent anywhere.
 *
 * The zip is `apps/web/.demo/demo-platform.zip` (git-ignored), imported by the page with `?url` (a hashed asset). It is
 * made again only when the fixture's scripts change (their hash is in `.demo/stamp`).
 */

const WEB_DIR = fileURLToPath(new URL('.', import.meta.url));
const FIXTURE_DIR = fileURLToPath(new URL('../../tools/fixture-repo/', import.meta.url));
export const DEMO_DIR = join(WEB_DIR, '.demo');
export const DEMO_ZIP = join(DEMO_DIR, 'demo-platform.zip');
/** The folder the zip holds: the repository's name. */
export const DEMO_REPO_FOLDER = 'platform';
/** The remote the demo shows (never contacted: the demo's repo worker refuses every remote operation). */
export const DEMO_ORIGIN_URL = 'https://github.com/acme/platform.git';
/** One time for every entry, so the same repository gives the same zip (and the service worker's version stays). */
const ZIP_TIME = new Date('2026-01-01T00:00:00Z');

const filesBelow = (dir: string): string[] => {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(`${relative(dir, full)}/`, ...filesBelow(full).map((p) => `${name}/${p}`));
    else out.push(name);
  }
  return out;
};

function fixtureHash(): string {
  const h = createHash('sha256').update('demo-repo v1');
  for (const p of filesBelow(FIXTURE_DIR)) if (!p.endsWith('/')) h.update(p).update(readFileSync(join(FIXTURE_DIR, p)));
  return h.digest('hex');
}

function git(cwd: string, args: readonly string[]): void {
  const r = spawnSync('git', ['-c', 'core.hooksPath=.no-hooks', '-c', 'gc.auto=0', ...args], { cwd, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  if (r.status !== 0) throw new Error(`[web demo] git ${args.join(' ')} failed: ${r.stderr || r.error?.message}`);
}

/** Makes `.demo/demo-platform.zip` unless it is there for the current fixture. Returns its path. */
export function ensureDemoRepoZip(): string {
  const stamp = join(DEMO_DIR, 'stamp');
  const hash = fixtureHash();
  if (existsSync(DEMO_ZIP) && existsSync(stamp) && readFileSync(stamp, 'utf8') === hash) return DEMO_ZIP;
  const tmp = mkdtempSync(join(tmpdir(), 'gitedit-demo-'));
  try {
    const r = spawnSync(process.execPath, [join(FIXTURE_DIR, 'create.mjs'), tmp, '--state', 'changes', '--quiet'], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`[web demo] tools/fixture-repo/create.mjs failed: ${r.stderr || r.error?.message}`);
    const repo = join(tmp, DEMO_REPO_FOLDER);
    // The browser has no executable bit, and the remote is only a name in the demo.
    git(repo, ['config', 'core.filemode', 'false']);
    git(repo, ['remote', 'set-url', 'origin', DEMO_ORIGIN_URL]);
    // One pack instead of hundreds of loose objects; no hooks, logs or other leftovers in the browser.
    git(repo, ['gc', '--quiet', '--prune=now']);
    for (const leftover of ['hooks', 'logs', 'description', 'info', 'COMMIT_EDITMSG', 'ORIG_HEAD', 'FETCH_HEAD'])
      rmSync(join(repo, '.git', leftover), { recursive: true, force: true });
    const files: Zippable = {};
    for (const p of filesBelow(repo)) {
      const name = `${DEMO_REPO_FOLDER}/${p}`;
      if (p.endsWith('/')) files[name] = [new Uint8Array(), { mtime: ZIP_TIME }];
      else {
        const stored = /^\.git\/objects\/|\.(pack|idx|png|jpe?g|gif|webp|zip|pdf)$/i.test(p);
        files[name] = [readFileSync(join(repo, p)), { level: stored ? 0 : 6, mtime: ZIP_TIME }];
      }
    }
    mkdirSync(DEMO_DIR, { recursive: true });
    writeFileSync(DEMO_ZIP, zipSync(files));
    writeFileSync(stamp, hash);
    return DEMO_ZIP;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
