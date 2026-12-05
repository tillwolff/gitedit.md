import { GitEditError, type OsId, type ProcessRunner } from '@gitedit/platform';
import type { GitCapabilities, GitInstallation } from '../types';
import { compareVersions, parseGitVersion } from './parsers';

/** Minimum supported git (D-11): `merge-tree --write-tree`, `cat-file --batch-command`, `--path-format`. */
export const MIN_GIT_VERSION = '2.39.0';

/** Well-known install locations per OS, tried after the settings path and the login-shell PATH (IMPLEMENTATION 3.7). */
export function wellKnownGitPaths(os: OsId | undefined, env: { localAppData?: string; programFiles?: string; home?: string } = {}): string[] {
  const win = [
    `${env.programFiles ?? 'C:\\Program Files'}\\Git\\cmd\\git.exe`,
    'C:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
    ...(env.localAppData ? [`${env.localAppData}\\Programs\\Git\\cmd\\git.exe`] : []),
    ...(env.home ? [`${env.home}\\scoop\\apps\\git\\current\\cmd\\git.exe`] : []),
    'C:\\ProgramData\\chocolatey\\bin\\git.exe',
  ];
  const mac = ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/opt/local/bin/git'];
  const linux = ['/usr/bin/git', '/usr/local/bin/git', '/bin/git', '/snap/bin/git'];
  const list = os === 'win' ? win : os === 'mac' ? mac : os === 'linux' ? linux : [...win, ...mac, ...linux];
  return [...new Set(list)];
}

export interface ProbeOptions {
  readonly runner: ProcessRunner;
  readonly gitPath?: string;
  readonly bundledGitPath?: string;
  readonly os?: OsId;
  readonly env?: Readonly<Record<string, string>>;
  readonly wellKnown?: readonly string[];
  readonly wellKnownEnv?: { localAppData?: string; programFiles?: string; home?: string };
  /** Working directory for the probe calls (absolute; default `.`). */
  readonly cwd?: string;
}

/** A located git plus its display string ("git 2.52.0 (system)"). */
export interface ProbedGit extends GitInstallation {
  readonly display: string;
}

/**
 * Finds the git to use (IMPLEMENTATION 3.7 "Finding git"): 1. the settings path, 2. the login-shell PATH (the
 * runner's `which`), 3. well-known locations, 4. `/usr/bin/git` on macOS only if `xcode-select -p` succeeds (else the
 * stub would open an install dialog), 5. the bundled dugite-native git (Q-02; not shipped yet: reported as
 * `bundledFallback: 'deferred'`). The first installation >= {@link MIN_GIT_VERSION} wins; if only older ones exist the
 * newest is returned with `supported: false` (open() then fails with `GIT_TOO_OLD`). None at all: `GIT_NOT_FOUND`.
 */
export async function probeGitInstallation(o: ProbeOptions): Promise<ProbedGit> {
  const tried: string[] = [];
  const found: ProbedGit[] = [];
  const bundledFallback: 'available' | 'deferred' = o.bundledGitPath ? 'available' : 'deferred';
  const consider = async (path: string | null | undefined, source: GitInstallation['source']): Promise<ProbedGit | null> => {
    if (!path || tried.includes(path)) return null;
    tried.push(path);
    if (source !== 'settings' && source !== 'bundled' && isMacSystemGit(path, o.os) && !(await xcodeToolsInstalled(o.runner, o.cwd ?? '/'))) return null;
    const version = await gitVersion(o.runner, path, o.env, o.cwd);
    if (!version) return null;
    const supported = compareVersions(version, MIN_GIT_VERSION) >= 0;
    const label = source === 'bundled' ? 'bundled' : 'system';
    const g: ProbedGit = { path, version, source, supported, bundledFallback, display: `git ${version} (${label})` };
    found.push(g);
    return supported ? g : null;
  };

  const hit =
    (await consider(o.gitPath, 'settings')) ??
    (await consider(await safeWhich(o.runner), 'login-shell-path')) ??
    (await firstOf(o.wellKnown ?? wellKnownGitPaths(o.os, o.wellKnownEnv), (p) =>
      consider(p, p === '/usr/bin/git' && o.os === 'mac' ? 'xcode' : 'well-known'),
    )) ??
    (o.os === 'mac' ? await consider('/usr/bin/git', 'xcode') : null) ??
    (await consider(o.bundledGitPath, 'bundled'));
  if (hit) return hit;
  if (found.length > 0) return found.sort((a, b) => compareVersions(b.version, a.version))[0]!;
  throw new GitEditError('GIT_NOT_FOUND', 'git was not found on this computer. Install git 2.39 or newer.', {
    details: { tried, bundledFallback },
  });
}

async function firstOf<T>(items: readonly string[], f: (s: string) => Promise<T | null>): Promise<T | null> {
  for (const i of items) {
    const r = await f(i);
    if (r) return r;
  }
  return null;
}

async function safeWhich(runner: ProcessRunner): Promise<string | null> {
  try {
    return await runner.which('git');
  } catch {
    return null;
  }
}

function isMacSystemGit(path: string, os: OsId | undefined): boolean {
  return path === '/usr/bin/git' && (os === 'mac' || os === undefined);
}

/** `xcode-select -p` exits 0 when the Command Line Tools are installed; on non-macOS it does not exist (fine). */
async function xcodeToolsInstalled(runner: ProcessRunner, cwd: string): Promise<boolean> {
  try {
    const r = await runner.run('xcode-select', ['-p'], { cwd, timeoutMs: 5000 });
    return r.exitCode === 0;
  } catch {
    // Not macOS (no xcode-select): /usr/bin/git is a real git.
    return true;
  }
}

/** Runs `<path> --version`; `null` when it cannot be started or is not git. */
export async function gitVersion(runner: ProcessRunner, path: string, env?: Readonly<Record<string, string>>, cwd = '.'): Promise<string | null> {
  try {
    const r = await runner.run(path, ['--version'], { cwd, env: { ...env, LANGUAGE: 'C', LC_ALL: 'C' }, timeoutMs: 15_000 });
    if (r.exitCode !== 0) return null;
    return parseGitVersion(new TextDecoder().decode(r.stdout));
  } catch {
    return null;
  }
}

/** `2.39.0` → `2.39`, for messages ("GitEdit needs git 2.39 or newer"). */
const MIN_GIT_LABEL = MIN_GIT_VERSION.replace(/^(\d+\.\d+)\.0$/, '$1');

/**
 * Whether `path` names the git program (Settings > Git "Choose…"): `git.exe` on Windows and `git` on macOS (any case:
 * their file systems ignore it), exactly `git` on Linux, either elsewhere. Other programs are never run as git.
 */
export function isGitProgramName(path: string, os: OsId | undefined): boolean {
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  if (os === 'win') return /^git\.exe$/i.test(name);
  if (os === 'mac') return /^git$/i.test(name);
  if (os === 'linux') return name === 'git';
  return name === 'git' || name === 'git.exe';
}

export interface ChosenGitOptions {
  readonly runner: ProcessRunner;
  /** Absolute path of the file the user chose. */
  readonly path: string;
  readonly os?: OsId;
  readonly env?: Readonly<Record<string, string>>;
  /** Working directory for the calls (absolute; default `.`). */
  readonly cwd?: string;
}

/**
 * Checks a git program the user chose in Settings (Git "Choose…"; step 1 of "Finding git", IMPLEMENTATION 3.7) before
 * it is kept: the file must be named like git ({@link isGitProgramName}; nothing else is ever started), run as git
 * (`--version`) and be at least {@link MIN_GIT_VERSION}. On macOS, `/usr/bin/git` counts only when the Command Line
 * Tools are installed (otherwise the stub opens an install dialog and is not run). Rejects `GIT_NOT_FOUND` with
 * `details.reason` `name`, `xcode` or `not-git`, or `GIT_TOO_OLD` with `details.version`.
 */
export async function checkChosenGit(o: ChosenGitOptions): Promise<ProbedGit> {
  const { path } = o;
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  if (!isGitProgramName(path, o.os)) {
    throw new GitEditError('GIT_NOT_FOUND', `“${name}” is not git. Choose the file named ${o.os === 'win' ? 'git.exe' : 'git'}.`, {
      details: { path, reason: 'name' },
    });
  }
  if (isMacSystemGit(path, o.os) && !(await xcodeToolsInstalled(o.runner, o.cwd ?? '/'))) {
    throw new GitEditError('GIT_NOT_FOUND', '/usr/bin/git needs the Xcode Command Line Tools. Install them, or choose another git.', {
      details: { path, reason: 'xcode' },
    });
  }
  const version = await gitVersion(o.runner, path, o.env, o.cwd);
  if (!version) throw new GitEditError('GIT_NOT_FOUND', `“${path}” could not be run as git.`, { details: { path, reason: 'not-git' } });
  if (compareVersions(version, MIN_GIT_VERSION) < 0) {
    throw new GitEditError('GIT_TOO_OLD', `This is git ${version}. GitEdit needs git ${MIN_GIT_LABEL} or newer.`, { details: { path, version } });
  }
  return { path, version, source: 'settings', supported: true, bundledFallback: 'deferred', display: `git ${version} (system)` };
}

/** Optional features by version. */
export interface GitFeatures {
  /** `git fetch --porcelain` (2.41). */
  readonly fetchPorcelain: boolean;
}

export function gitFeatures(version: string): GitFeatures {
  return { fetchPorcelain: compareVersions(version, '2.41.0') >= 0 };
}

/** Capability flags of the desktop CLI engine (IMPLEMENTATION 3.7 / 5.1). */
export function cliCapabilities(g: { display: string }, o: { lfs: boolean; objectFormat?: 'sha1' | 'sha256' }): GitCapabilities {
  return {
    engine: 'git-cli',
    version: g.display,
    objectFormats: ['sha1', 'sha256'],
    transports: ['https', 'ssh', 'file'],
    hooks: true,
    credentialHelpers: true,
    signing: { gpg: true, ssh: true, x509: true, providerVerified: false },
    attributes: 'full',
    lfs: o.lfs ? 'git-lfs' : 'none',
    partialClone: true,
    sparseCones: true,
    lazyHistory: false,
    rebase: 'native',
    blame: 'local',
    renames: 'git',
    externalWriters: true,
  };
}
