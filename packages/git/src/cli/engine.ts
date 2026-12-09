import { GitEditError, isGitEditError, runTask, type FileSystem, type OsId, type ProcessRunner, type Task, type Watcher } from '@gitedit/platform';
import type { GitEngine, Repo } from '../repo';
import type { GitCapabilities, GitInstallation, RepoLocation } from '../types';
import { cliCapabilities, gitEnv, gitFeatures, isBundledGit, probeGitInstallation, type BundledGit, type ProbedGit } from './discovery';
import { gitFailure } from './errors';
import { GitExecutor } from './exec';
import { parseProgressLine } from './parsers';
import { branchNameProblem } from './refname';
import { CliRepo, type OperationMarker, type StashConflictMarker, type StashConflictRecords } from './repo';
import { sleep, splitHost, splitLines, utf8 } from './util';

/**
 * The desktop git CLI driver (D-11, IMPLEMENTATION 3.7). Plain TypeScript on a {@link ProcessRunner}; it runs in
 * the Electron host utilityProcess. See the rules on {@link GitEngine} and `Repo`.
 */
export interface CliGitEngineOptions {
  readonly runner: ProcessRunner;
  /**
   * Opens a {@link FileSystem} rooted at an absolute host directory. The driver uses it for the git dirs (HEAD, index
   * and state-file stats for snapshots, fingerprints and operation detection), the worktree (conflict resolutions,
   * moves of untracked files) and the hooks dir / commit template. Desktop: `(root) => createNodeFileSystem({ root })`.
   * Required by `open()`; `probe`, `discover`, `init` and `clone` work without it.
   */
  readonly openFileSystem?: (absRoot: string) => Promise<FileSystem>;
  /**
   * Raw watcher used for the git-dir fingerprint (HEAD, index, refs, state files). Optional: the host can instead
   * feed its shared watcher's git-dir events to `CliRepo.ingestGitDirEvents` (preferred; avoids a second watcher).
   */
  readonly watcher?: Watcher;
  /** Path from user settings (takes precedence). */
  readonly gitPath?: string;
  /**
   * The git that ships with the app (dugite-native, Q-02), tried after every installed git; see `bundledGitLayout`.
   * Pass it to every engine, also one given the bundled path as `gitPath`: its calls need its environment.
   */
  readonly bundledGit?: BundledGit;
  /** Extra environment (askpass bridge: `GIT_ASKPASS`, `SSH_ASKPASS`, `GITEDIT_ASKPASS_PIPE`, ...; see `askpassEnv`). */
  readonly env?: Readonly<Record<string, string>>;
  /** Called for every git invocation (debug log; args only, never env). */
  readonly trace?: (e: { args: readonly string[]; durationMs: number; exitCode: number }) => void;
  /** Host OS (selects well-known install locations; enables the macOS `xcode-select` guard). */
  readonly os?: OsId;
  /** Values for well-known Windows locations (`%LOCALAPPDATA%`, `%ProgramFiles%`, home). */
  readonly wellKnownEnv?: { localAppData?: string; programFiles?: string; home?: string };
  /** Overrides the well-known location list (tests). */
  readonly wellKnownPaths?: readonly string[];
  /** Absolute directory for calls that are not tied to a repository (probe, discover, init, clone). Default `.`. */
  readonly cwd?: string;
  /** Lock retry backoff (default 100/250/500/1000/2000 ms). */
  readonly lockRetryDelaysMs?: readonly number[];
  /** Idle time before the long-lived `cat-file` child is closed (default 10 s). */
  readonly catFileIdleMs?: number;
  /**
   * Markers of the operations GitEdit started (merge labels, `startedByGitEdit`), keyed by git dir. Default: one map per
   * engine. Pass a shared map when a repository is reopened with another engine (the host does when the git program
   * changes), so an operation in progress keeps its labels.
   */
  readonly markers?: Map<string, OperationMarker>;
  /**
   * The conflicts GitEdit's own `stash apply` left (their markers' labels), keyed by git dir; shared like `markers`.
   * Default: a `Map` per engine. The desktop host passes one kept in its data folder, so they outlive a restart (B4).
   */
  readonly stashConflicts?: StashConflictRecords;
}

/** The engine returned by {@link createCliGitEngine}; `open()` resolves to a {@link CliRepo}. */
export interface CliGitEngine extends GitEngine {
  readonly kind: 'git-cli';
  open(location: RepoLocation): Promise<CliRepo>;
  /** Capabilities of the probed git (after `probe()`/`open()`). */
  capabilities(): Promise<GitCapabilities>;
}

export function createCliGitEngine(options: CliGitEngineOptions): CliGitEngine {
  if (!options || typeof options.runner?.run !== 'function') {
    throw new GitEditError('INVALID_ARGUMENT', 'createCliGitEngine needs a ProcessRunner.');
  }
  const cwd = options.cwd ?? '.';
  const markers = options.markers ?? new Map<string, OperationMarker>();
  const stashConflicts: StashConflictRecords = options.stashConflicts ?? new Map<string, StashConflictMarker>();
  let probed: Promise<ProbedGit> | null = null;
  let caps: Promise<GitCapabilities> | null = null;

  const probe = (): Promise<ProbedGit> => {
    probed ??= probeGitInstallation({
      runner: options.runner,
      ...(options.gitPath ? { gitPath: options.gitPath } : {}),
      ...(options.bundledGit ? { bundledGit: options.bundledGit } : {}),
      ...(options.os ? { os: options.os } : {}),
      ...(options.env ? { env: options.env } : {}),
      ...(options.wellKnownPaths ? { wellKnown: options.wellKnownPaths } : {}),
      ...(options.wellKnownEnv ? { wellKnownEnv: options.wellKnownEnv } : {}),
      cwd,
    }).catch((e: unknown) => {
      probed = null;
      throw e;
    });
    return probed;
  };

  const executor = async (): Promise<{ git: ProbedGit; exec: GitExecutor }> => {
    const git = await probe();
    if (!git.supported) {
      throw new GitEditError('GIT_TOO_OLD', `GitEdit needs git 2.39 or newer; ${git.display} is installed.`, {
        details: { version: git.version, path: git.path },
      });
    }
    return { git, exec: makeExec(git.path) };
  };

  const makeExec = (gitPath: string, lockReleased?: () => Promise<void>, lockReleases?: () => number) => {
    const env = isBundledGit(gitPath, options.bundledGit) ? gitEnv(options.bundledGit, options.env) : options.env;
    return new GitExecutor({
      runner: options.runner,
      gitPath,
      ...(env ? { env } : {}),
      ...(options.trace ? { trace: options.trace } : {}),
      ...(options.lockRetryDelaysMs ? { lockRetryDelaysMs: options.lockRetryDelaysMs } : {}),
      ...(lockReleased ? { lockReleased } : {}),
      ...(lockReleases ? { lockReleases } : {}),
    });
  };

  const capabilities = (): Promise<GitCapabilities> => {
    caps ??= (async () => {
      const { git, exec } = await executor();
      const lfs = await exec.raw(['lfs', 'version'], { cwd }).then(
        (r) => r.exitCode === 0,
        () => false,
      );
      return cliCapabilities(git, { lfs });
    })().catch((e: unknown) => {
      caps = null;
      throw e;
    });
    return caps;
  };

  const discover = async (absPath: string): Promise<RepoLocation | null> => {
    const { exec } = await executor();
    const base = ['-C', absPath, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--is-bare-repository', '--show-object-format'];
    const r = await exec.raw([...base, '--show-toplevel'], { cwd });
    let lines: string[];
    if (r.exitCode === 0) lines = splitLines(utf8(r.stdout));
    else {
      if (/not a git repository|cannot change to/i.test(r.stderr)) return null;
      const r2 = await exec.raw(base, { cwd });
      if (r2.exitCode !== 0) {
        if (/not a git repository|cannot change to/i.test(r2.stderr)) return null;
        throw gitFailure(['rev-parse'], r2.exitCode, r2.stderr, { details: { path: absPath } });
      }
      lines = splitLines(utf8(r2.stdout));
    }
    const [gitDir, commonDir, bare, format, top] = lines;
    if (!gitDir || !commonDir) return null;
    const isBare = bare === 'true';
    let root = top;
    if (!root) {
      if (!isBare) {
        // Inside the git dir of a non-bare repository: the worktree is the parent of `.git`.
        const { parent, name } = splitHost(gitDir);
        if (name !== '.git') return null;
        root = parent;
      } else root = gitDir;
    }
    return {
      root,
      gitDir,
      commonDir,
      isBare,
      isLinkedWorktree: gitDir !== commonDir,
      objectFormat: format === 'sha256' ? 'sha256' : 'sha1',
    };
  };

  const engine: CliGitEngine = {
    kind: 'git-cli',

    async probe(): Promise<GitInstallation> {
      return probe();
    },

    capabilities,

    discover,

    async init(absPath, o = {}) {
      const { exec } = await executor();
      let branch = o.initialBranch;
      if (branch === undefined) {
        const r = await exec.raw(['config', '--get', 'init.defaultBranch'], { cwd });
        branch = utf8(r.stdout).trim() || 'main';
      }
      const problem = branchNameProblem(branch);
      if (problem) throw new GitEditError('INVALID_REF', problem, { details: { branch } });
      await exec.run(['init', '--quiet', `--initial-branch=${branch}`, '--', absPath], { cwd });
      const loc = await discover(absPath);
      if (!loc) throw new GitEditError('GIT_FAILED', 'git init did not create a repository.', { details: { path: absPath } });
      return loc;
    },

    clone(url, absDest, o = {}): Task<RepoLocation> {
      const name = /([^/\\:]+?)(?:\.git)?[/\\]*$/.exec(url)?.[1] ?? url;
      return runTask(
        `Cloning ${name}`,
        async (ctx) => {
          if (!url || url.startsWith('-') || /[\0\n]/.test(url))
            throw new GitEditError('INVALID_ARGUMENT', 'This is not a repository URL.', { details: { url } });
          if (o.branch !== undefined && (o.branch.startsWith('-') || /[\s\0]/.test(o.branch)))
            throw new GitEditError('INVALID_REF', `"${o.branch}" is not a valid branch name.`);
          if (o.depth !== undefined && (!Number.isInteger(o.depth) || o.depth < 1))
            throw new GitEditError('INVALID_ARGUMENT', 'Depth must be a positive whole number.');
          const { exec } = await executor();
          const { parent, name: destName } = splitHost(absDest);
          let parentFs: FileSystem | null = null;
          let existed = true;
          try {
            parentFs = options.openFileSystem ? await options.openFileSystem(parent) : null;
            existed = parentFs ? (await parentFs.stat(destName)) !== null : true;
          } catch {
            parentFs = null;
          }
          let buf = '';
          const args = ['clone', '--progress', ...(o.branch ? [`--branch=${o.branch}`] : []), ...(o.depth ? [`--depth=${o.depth}`] : []), '--', url, absDest];
          try {
            await exec.run(args, {
              cwd,
              signal: ctx.signal,
              onStderr: (t) => {
                buf += t;
                const parts = buf.split(/[\r\n]/);
                buf = parts.pop() ?? '';
                for (const line of parts) {
                  const p = parseProgressLine(line);
                  if (p)
                    ctx.report({
                      phase: p.phase,
                      message: p.message,
                      ...(p.completed !== undefined ? { completed: p.completed } : {}),
                      ...(p.total !== undefined ? { total: p.total } : {}),
                    });
                  else if (line.trim()) ctx.log(line.trim());
                }
              },
            });
          } catch (e) {
            if (!existed && parentFs) await removeWithRetry(parentFs, destName);
            throw e;
          }
          const loc = await discover(absDest);
          if (!loc) throw new GitEditError('GIT_FAILED', 'The clone did not produce a repository.', { details: { path: absDest } });
          return loc;
        },
        o.signal ? { signal: o.signal } : {},
      );
    },

    async open(location: RepoLocation): Promise<CliRepo> {
      if (!options.openFileSystem) {
        throw new GitEditError('UNSUPPORTED', 'The git engine needs host file access (openFileSystem) to open a repository.');
      }
      const [{ git }, repoCaps] = await Promise.all([executor(), capabilities()]);
      const [gitFs, commonFs, worktreeFs] = await Promise.all([
        options.openFileSystem(location.gitDir),
        location.commonDir === location.gitDir ? null : options.openFileSystem(location.commonDir),
        options.openFileSystem(location.root),
      ]);
      // The repo wakes its own lock-retry waits; the executor needs the repo, so bind late.
      let repo: CliRepo | null = null;
      const exec = makeExec(
        git.path,
        () => repo?.lockReleased() ?? new Promise<void>(() => {}),
        () => repo?.lockReleases ?? 0,
      );
      repo = new CliRepo({
        exec,
        location,
        caps: repoCaps,
        features: gitFeatures(git.version),
        gitFs,
        commonFs: commonFs ?? gitFs,
        worktreeFs,
        openFileSystem: options.openFileSystem,
        ...(options.watcher ? { watcher: options.watcher } : {}),
        markers,
        stashConflicts,
        ...(options.catFileIdleMs !== undefined ? { catFileIdleMs: options.catFileIdleMs } : {}),
      });
      return repo;
    },
  };
  return engine;
}

async function removeWithRetry(fs: FileSystem, name: string): Promise<void> {
  // A killed git may hold handles for a moment on Windows.
  for (const delay of [0, 100, 250, 500, 1000]) {
    if (delay) await sleep(delay);
    try {
      await fs.remove(name, { recursive: true });
      return;
    } catch (e) {
      if (isGitEditError(e, 'NOT_FOUND')) return;
    }
  }
}

/** Type guard: the repo came from the CLI engine (extra methods: `stashApply`, `ingestGitDirEvents`, ...). */
export function isCliRepo(r: Repo): r is CliRepo {
  return r instanceof CliRepo;
}
