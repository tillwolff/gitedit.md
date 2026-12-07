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

/**
 * The git that ships with the app (Q-02, F6): dugite-native (Git for Windows' MinGit build on Windows, with Git LFS and
 * Git Credential Manager), unpacked next to the app (`<resources>/git`). Used only when no installed git >= 2.39 is
 * found, so the app and the user's own git keep sharing one configuration where there is one (IMPLEMENTATION 3.7).
 */
export interface BundledGit {
  /** Absolute path of the executable: `<dir>\cmd\git.exe` on Windows, `<dir>/bin/git` elsewhere. */
  readonly path: string;
  /**
   * What it needs in its environment, since it does not live where it was built: its exec path (the programs git runs,
   * such as `git-remote-https` and `git-lfs`), templates for `git init` and, outside Windows, its own system config
   * (which includes `/etc/gitconfig`) and on Linux its certificates. Applied to every call of this git, under the
   * engine's own `env`.
   */
  readonly env: Readonly<Record<string, string>>;
}

/** dugite-native's folder of the MSYS2 environment inside the Windows build, by Node's `process.arch`. */
const WINDOWS_GIT_SUBFOLDER: Readonly<Record<string, string>> = { x64: 'ucrt64', arm64: 'clangarm64', ia32: 'mingw32' };

/**
 * Where the executable and the environment of a dugite-native build unpacked into `dir` are (as dugite's own
 * `setupEnvironment` does it), for `os` and `arch` (Node's `process.arch`). `inherited` is the host's environment: a
 * `GIT_SSL_CAINFO` the user set there is kept on Linux. `null` for an OS or architecture dugite-native has no build for.
 */
export function bundledGitLayout(dir: string, os: OsId, arch: string, inherited: Readonly<Record<string, string | undefined>> = {}): BundledGit | null {
  if (os === 'win') {
    const sub = WINDOWS_GIT_SUBFOLDER[arch];
    if (!sub) return null;
    const root = trimTrailingSeparators(dir, '\\/');
    return {
      path: `${root}\\cmd\\git.exe`,
      env: { GIT_EXEC_PATH: `${root}\\${sub}\\libexec\\git-core`, GIT_TEMPLATE_DIR: `${root}\\${sub}\\share\\git-core\\templates` },
    };
  }
  if (os !== 'mac' && os !== 'linux') return null;
  if (arch !== 'x64' && arch !== 'arm64' && !(os === 'linux' && (arch === 'arm' || arch === 'ia32'))) return null;
  const root = trimTrailingSeparators(dir, '/');
  return {
    path: `${root}/bin/git`,
    env: {
      GIT_EXEC_PATH: `${root}/libexec/git-core`,
      GIT_TEMPLATE_DIR: `${root}/share/git-core/templates`,
      // dugite-native's own system config: its defaults, then an [include] of /etc/gitconfig.
      GIT_CONFIG_SYSTEM: `${root}/etc/gitconfig`,
      ...(os === 'linux' ? { PREFIX: root, ...(inherited['GIT_SSL_CAINFO'] ? {} : { GIT_SSL_CAINFO: `${root}/ssl/cacert.pem` }) } : {}),
    },
  };
}

/** `dir` without separators (any character of `seps`) at its end; a loop, not a regular expression (no backtracking). */
function trimTrailingSeparators(dir: string, seps: string): string {
  let end = dir.length;
  while (end > 1 && seps.includes(dir[end - 1]!)) end--;
  return dir.slice(0, end);
}

export interface ProbeOptions {
  readonly runner: ProcessRunner;
  readonly gitPath?: string;
  /** The git that ships with the app, tried last ({@link BundledGit}). */
  readonly bundledGit?: BundledGit;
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
 * stub would open an install dialog), 5. the git that ships with the app (`bundledGit`, Q-02; `bundledFallback` says
 * whether there is one). The first installation >= {@link MIN_GIT_VERSION} wins; if only older ones exist the newest is
 * returned with `supported: false` (open() then fails with `GIT_TOO_OLD`). None at all: `GIT_NOT_FOUND`. The bundled
 * git is recognised by its path wherever it comes from (an engine for one repository gets it as `gitPath`): it is
 * reported as `bundled` and runs with its environment.
 */
export async function probeGitInstallation(o: ProbeOptions): Promise<ProbedGit> {
  const tried: string[] = [];
  const found: ProbedGit[] = [];
  const bundledFallback: 'available' | 'deferred' = o.bundledGit ? 'available' : 'deferred';
  const consider = async (path: string | null | undefined, given: GitInstallation['source']): Promise<ProbedGit | null> => {
    if (!path || tried.includes(path)) return null;
    tried.push(path);
    const bundled = isBundledGit(path, o.bundledGit);
    const source = bundled ? 'bundled' : given;
    if (source !== 'settings' && source !== 'bundled' && isMacSystemGit(path, o.os) && !(await xcodeToolsInstalled(o.runner, o.cwd ?? '/'))) return null;
    const version = await gitVersion(o.runner, path, bundled ? gitEnv(o.bundledGit, o.env) : o.env, o.cwd);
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
    (await consider(o.bundledGit?.path, 'bundled'));
  if (hit) return hit;
  if (found.length > 0) return found.sort((a, b) => compareVersions(b.version, a.version))[0]!;
  throw new GitEditError('GIT_NOT_FOUND', 'git was not found on this computer. Install git 2.39 or newer.', {
    details: { tried, bundledFallback },
  });
}

/** Whether `path` is the bundled git's executable (Windows paths compare without case). */
export function isBundledGit(path: string, bundled: BundledGit | undefined): boolean {
  if (!bundled) return false;
  return /^[a-z]:\\|^\\\\/i.test(path) ? path.toLowerCase() === bundled.path.toLowerCase() : path === bundled.path;
}

/** The environment of the calls of the git at `path`: the bundled git's own under the engine's `env`. */
export function gitEnv(bundled: BundledGit | undefined, env: Readonly<Record<string, string>> | undefined): Readonly<Record<string, string>> | undefined {
  return bundled ? { ...bundled.env, ...env } : env;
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
