/**
 * Git on a folder of the user's own computer (the web plan's "local folder mode", experimental, Chromium only; F59):
 * the web engine reads a repository that desktop git made and still changes, through the File System Access API.
 * The plan lists what can go wrong there and asks to check each problem again against real git before building on it;
 * the results are in docs/specs/web-git-parity.md ("Local folder mode") and `test/web-local.test.ts`. This module is
 * what came out of it:
 *
 * - {@link inspectLocalRepository}: what in the repository the web engine cannot read (SHA-256 objects, reftable, a
 *   split or sparse index, a linked worktree whose git folder is elsewhere, packs too large for the tab's memory) and
 *   what it reads but cannot do (hooks, signing, submodules).
 * - {@link createLocalIsoGitFs}: isomorphic-git's file system client on such a repository: it reads an index of
 *   version 4 as version 3, adds a `core.autocrlf` the user's global git config would have given (the browser cannot
 *   read that file), refuses every write where the browser only reads, and lets the write phase's guard (`index.lock`,
 *   D-61) check every write in the git folder.
 * - {@link lineEndingOnlyChanges}: which files differ from the index only in their line endings, to tell a checkout
 *   made with `core.autocrlf=true` (Git for Windows' default) from real changes.
 */
import * as iso from 'isomorphic-git';
import { GitEditError } from '@gitedit/platform';
import type { StatusEntry } from '../types';
import type { IsoGitFs } from './fs';
import { indexFileInfo, indexV4AsV3 } from './index-file';

export type LocalRepoProblemCode =
  | 'linked-worktree'
  | 'repository-format'
  | 'sha256'
  | 'reftable'
  | 'split-index'
  | 'sparse-index'
  | 'index-version'
  | 'large-pack'
  | 'submodules'
  | 'hooks'
  | 'signing';

export interface LocalRepoProblem {
  readonly code: LocalRepoProblemCode;
  /** The web engine cannot read the repository: it does not open. Otherwise it opens and the problem is a limit. */
  readonly blocking: boolean;
  /** For people: what it is and what to do instead. */
  readonly message: string;
}

export interface LocalRepoInspection {
  readonly problems: readonly LocalRepoProblem[];
  /** `core.autocrlf` as the repository's own config sets it (`null`: not set there, the user's global one applies). */
  readonly autocrlf: string | null;
  /** The root `.gitattributes` turns on line-ending conversion for every file (`* text=auto`, `* text`, `* eol=…`). */
  readonly attributesNormalize: boolean;
  /** `core.eol` as the repository's own config sets it, or `null`. */
  readonly coreEol: string | null;
  /** The index file's version (2 to 4), or `null` when there is none (yet) or it is not readable. */
  readonly indexVersion: number | null;
  /** `core.ignorecase` (Windows and macOS): `.gitattributes` patterns match whatever the case. */
  readonly ignoreCase: boolean;
  /** `core.filemode` as the repository's config sets it (git writes it at init: `false` on Windows), or `null`. */
  readonly fileMode: boolean | null;
  /** `core.symlinks` as the repository's config sets it (Git for Windows writes `false`), or `null` (git: `true`). */
  readonly symlinks: boolean | null;
  /** `core.sparseCheckout` is on: git checks out only some files, by rules the browser does not apply. */
  readonly sparseCheckout: boolean;
  /**
   * An index entry is marked skip-worktree without a sparse checkout (`git update-index --skip-worktree`, commonly
   * for a settings file changed on this computer only): git neither shows nor commits that file's changes, and refuses
   * to overwrite them. The browser's git writes every file (review of the round 3 fixes).
   */
  readonly skipWorktree: boolean;
  /**
   * An index entry is marked assume-unchanged (`git update-index --assume-unchanged`, the more widely known command
   * for a file changed on this computer only; git sets the mark itself with `core.ignoreStat`): git does not look at
   * that file, so it neither shows nor commits its changes, and refuses a switch that would overwrite them. The
   * browser's git looks at every file, would stage and commit that one with the others, and takes the mark off every
   * entry when it writes the index (P4 of the review of the round 3 follow-up commits).
   */
  readonly assumeUnchanged: boolean;
  /** An operation another git program started and has not finished, or `null`. */
  readonly operation: 'merge' | 'rebase' | 'cherry-pick' | 'revert' | null;
}

/** git's files for an operation in progress, by the operation. */
const OPERATION_FILES = [
  ['MERGE_HEAD', 'merge'],
  ['rebase-merge', 'rebase'],
  ['rebase-apply', 'rebase'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'],
  // Between the picks of a cherry-pick or revert of several commits.
  ['sequencer', 'cherry-pick'],
] as const;

const DESKTOP = 'Open it in the GitEdit.md desktop app instead.';

const readText = async (fs: IsoGitFs, path: string): Promise<string | null> => {
  try {
    const t = await fs.promises.readFile(path, 'utf8');
    return typeof t === 'string' ? t : new TextDecoder().decode(t);
  } catch {
    return null;
  }
};

const readBytes = async (fs: IsoGitFs, path: string): Promise<Uint8Array | null> => {
  try {
    const b = await fs.promises.readFile(path);
    return typeof b === 'string' ? new TextEncoder().encode(b) : b;
  } catch {
    return null;
  }
};

/**
 * The values of a git config file as `section.key` (subsection kept: `remote.origin.url`), lower-case section and key,
 * last value wins. Enough for the keys this module reads; isomorphic-git reads the rest itself.
 */
export function parseGitConfig(text: string): Map<string, string> {
  const out = new Map<string, string>();
  let section = '';
  // Plain string scans, no backtracking regular expressions: the file is the folder's, so any length (CodeQL).
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[')) {
      const close = line.indexOf(']');
      if (close < 0) continue;
      const inner = line.slice(1, close).trim();
      const quote = inner.indexOf('"');
      if (quote < 0) section = inner.toLowerCase();
      else {
        const name = inner.slice(0, quote).trim().toLowerCase();
        const sub = inner.slice(quote + 1, inner.lastIndexOf('"') > quote ? inner.lastIndexOf('"') : undefined).replace(/\\(.)/g, '$1');
        section = `${name}.${sub}`;
      }
      continue;
    }
    if (section === '') continue;
    const eq = line.indexOf('=');
    const key = (eq < 0 ? line : line.slice(0, eq)).trim();
    if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(key)) continue;
    let value = eq < 0 ? 'true' : line.slice(eq + 1).trim();
    if (value.startsWith('"')) {
      const end = value.indexOf('"', 1);
      value = end < 0 ? value.slice(1) : value.slice(1, end);
    } else {
      // A comment starts at the first # or ; (values the keys read here never hold them).
      const cut = [value.indexOf('#'), value.indexOf(';')].filter((i) => i >= 0);
      if (cut.length > 0) value = value.slice(0, Math.min(...cut)).trim();
    }
    out.set(`${section}.${key.toLowerCase()}`, value);
  }
  return out;
}

const truthy = (v: string | undefined) => v !== undefined && /^(true|yes|on|1)$/i.test(v.trim());

/** Whether the root `.gitattributes` converts line endings of every file (`* text=auto`, `* text`, `* eol=lf|crlf`). */
export function attributesNormalizeAll(text: string | null): boolean {
  if (!text) return false;
  let on = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const [pattern, ...attrs] = line.split(/\s+/);
    if (pattern !== '*') continue;
    for (const a of attrs) {
      if (a === 'text' || a === 'text=auto' || a.startsWith('eol=')) on = true;
      else if (a === '-text' || a === 'binary' || a === '!text') on = false;
    }
  }
  return on;
}

/**
 * What in the repository at `/` (worktree, `.git` below it) the web engine cannot read, or reads with limits. Reads
 * only small files (`.git` or its `gitdir:` line, `config`, the index header and extensions, the pack sizes,
 * `.gitmodules`, `.gitattributes`, the hooks folder); never the objects.
 */
export async function inspectLocalRepository(fs: IsoGitFs, o: { readonly maxPackBytes: number }): Promise<LocalRepoInspection> {
  const problems: LocalRepoProblem[] = [];
  const add = (code: LocalRepoProblemCode, blocking: boolean, message: string) => problems.push({ code, blocking, message });
  const dotGit = await fs.promises.stat('/.git').catch(() => null);
  if (dotGit && !dotGit.isDirectory()) {
    // A linked worktree (`git worktree add`) or a submodule's checkout: `.git` is a file naming a git folder elsewhere.
    const line = (await readText(fs, '/.git')) ?? '';
    const sub = /[\\/]modules[\\/]/.test(line);
    add(
      'linked-worktree',
      true,
      sub
        ? "This folder is a submodule: its git data is in the main repository's folder, which the browser cannot reach. Open the main repository's folder instead."
        : "This folder is a linked worktree: its git data is in the main repository's folder, which the browser cannot reach. Open the main folder instead.",
    );
    return {
      problems,
      autocrlf: null,
      attributesNormalize: false,
      coreEol: null,
      indexVersion: null,
      ignoreCase: false,
      fileMode: null,
      symlinks: null,
      sparseCheckout: false,
      skipWorktree: false,
      assumeUnchanged: false,
      operation: null,
    };
  }
  const config = parseGitConfig((await readText(fs, '/.git/config')) ?? '');
  // `git sparse-checkout` keeps its settings in the worktree's own config (extensions.worktreeConfig).
  if (truthy(config.get('extensions.worktreeconfig')))
    for (const [k, v] of parseGitConfig((await readText(fs, '/.git/config.worktree')) ?? '')) config.set(k, v);
  const version = Number(config.get('core.repositoryformatversion') ?? '0');
  const format = (config.get('extensions.objectformat') ?? 'sha1').toLowerCase();
  const refs = (config.get('extensions.refstorage') ?? 'files').toLowerCase();
  if (format !== 'sha1') add('sha256', true, `This repository uses ${format.toUpperCase()} object names, which the browser cannot read yet. ${DESKTOP}`);
  if (refs !== 'files') add('reftable', true, `This repository keeps its branches in the ${refs} format, which the browser cannot read yet. ${DESKTOP}`);
  if (!Number.isInteger(version) || version > 1)
    add('repository-format', true, `This repository was made by a newer git than the browser understands. ${DESKTOP}`);
  else if (version === 1) {
    // git refuses unknown extensions in version 1; so does this. The ones below only matter to git itself.
    const known = new Set(['objectformat', 'refstorage', 'worktreeconfig', 'preciousobjects', 'noop', 'noop-v1', 'partialclone']);
    const unknown = [...config.keys()].filter((k) => k.startsWith('extensions.') && !known.has(k.slice('extensions.'.length)));
    if (unknown.length > 0) add('repository-format', true, `This repository uses git features the browser cannot read (${unknown.join(', ')}). ${DESKTOP}`);
  }

  const index = await readBytes(fs, '/.git/index');
  const info = index ? indexFileInfo(index) : null;
  if (info) {
    if (info.version < 2 || info.version > 4)
      add('index-version', true, `This repository's index has version ${info.version}, which the browser cannot read. ${DESKTOP}`);
    if (info.extensions.includes('link'))
      add('split-index', true, `This repository splits its index into two files (core.splitIndex), which the browser cannot read yet. ${DESKTOP}`);
    if (info.extensions.includes('sdir'))
      add('sparse-index', true, `This repository uses a sparse index (git sparse-checkout --sparse-index), which the browser cannot read yet. ${DESKTOP}`);
  }

  const packs = await fs.promises.readdir('/.git/objects/pack').catch(() => [] as string[]);
  let largest = 0;
  for (const name of packs) {
    if (!name.endsWith('.pack')) continue;
    const s = await fs.promises.stat(`/.git/objects/pack/${name}`).catch(() => null);
    if (s && s.size > largest) largest = s.size;
  }
  if (largest > o.maxPackBytes)
    add(
      'large-pack',
      true,
      `This repository's history is stored in a ${Math.round(largest / (1024 * 1024))} MB file, too large for the browser to read (the limit is ${Math.round(o.maxPackBytes / (1024 * 1024))} MB). ${DESKTOP}`,
    );

  if ((await fs.promises.stat('/.gitmodules').catch(() => null))?.isFile())
    add('submodules', false, 'Submodules are not shown in the browser; their folders stay as they are.');
  const hooksPath = config.get('core.hookspath');
  const hooks = (await fs.promises.readdir('/.git/hooks').catch(() => [] as string[])).filter((n) => !n.endsWith('.sample'));
  const husky = (await fs.promises.stat('/.husky').catch(() => null))?.isDirectory() ?? false;
  const preCommit = (await fs.promises.stat('/.pre-commit-config.yaml').catch(() => null)) !== null;
  if (hooksPath || hooks.length > 0 || husky || preCommit) add('hooks', false, 'This repository has git hooks. The browser cannot run them.');
  if (truthy(config.get('commit.gpgsign'))) add('signing', false, 'This repository signs its commits. The browser cannot sign them.');

  let operation: LocalRepoInspection['operation'] = null;
  for (const [file, op] of OPERATION_FILES) if (operation === null && (await fs.promises.stat(`/.git/${file}`).catch(() => null))) operation = op;

  return {
    problems,
    autocrlf: config.get('core.autocrlf') ?? null,
    attributesNormalize: attributesNormalizeAll(await readText(fs, '/.gitattributes')),
    coreEol: config.get('core.eol') ?? null,
    indexVersion: info?.version ?? null,
    ignoreCase: truthy(config.get('core.ignorecase')),
    fileMode: config.has('core.filemode') ? truthy(config.get('core.filemode')!) : null,
    symlinks: config.has('core.symlinks') ? truthy(config.get('core.symlinks')!) : null,
    sparseCheckout: truthy(config.get('core.sparsecheckout')),
    skipWorktree: info?.skipWorktree ?? false,
    assumeUnchanged: info?.assumeUnchanged ?? false,
    operation,
  };
}

/**
 * Why git in the browser may not change this local folder now (the write phase, D-61), or `null`: what it cannot read
 * (the inspection's blocking problems, `UNSUPPORTED`), what it reads but does not write yet (an index of version 4, a
 * sparse checkout, files marked skip-worktree or assume-unchanged: `READ_ONLY`, reason `local-git-read-only`,
 * `details.problem` names which), and an operation another git program left unfinished (`OPERATION_IN_PROGRESS`: a
 * commit here would lose its second parent). Editing the folder's files is not affected.
 */
export function localGitWriteBlocker(insp: LocalRepoInspection): GitEditError | null {
  const blocking = insp.problems.find((p) => p.blocking);
  if (blocking) return new GitEditError('UNSUPPORTED', blocking.message, { details: { reason: 'local-folder', problem: blocking.code } });
  const readOnly = (message: string, problem: string) =>
    new GitEditError('READ_ONLY', `${message} Edit the pages here, and stage and commit them in your usual git tool or the GitEdit.md desktop app.`, {
      details: { reason: 'local-git-read-only', problem },
    });
  if (insp.indexVersion === 4)
    return readOnly(
      'This repository keeps its index in a compact format (version 4, from feature.manyFiles) that the browser reads but does not write yet.',
      'index-version',
    );
  if (insp.sparseCheckout) return readOnly('This repository uses a sparse checkout, which the browser cannot keep up to date yet.', 'sparse-checkout');
  // Without this, a switch would overwrite such a file's changes, which git keeps and status does not show.
  if (insp.skipWorktree)
    return readOnly('Some files of this repository are marked for git to leave alone (skip-worktree), which the browser cannot do yet.', 'skip-worktree');
  // Without this, the browser would stage and commit such a file's changes, which git does not show, and its next
  // write of the index would take the mark off, so that desktop git shows and commits them too.
  if (insp.assumeUnchanged)
    return readOnly(
      'Some files of this repository are marked for git to take as unchanged (assume-unchanged), which the browser cannot do yet.',
      'assume-unchanged',
    );
  if (insp.operation) {
    const what =
      insp.operation === 'cherry-pick' ? 'A cherry-pick' : insp.operation === 'revert' ? 'A revert' : insp.operation === 'rebase' ? 'A rebase' : 'A merge';
    return new GitEditError(
      'OPERATION_IN_PROGRESS',
      `${what} that another git program started in this folder is not finished. Finish or abort it there first.`,
      {
        details: { reason: 'local-operation', operation: insp.operation },
      },
    );
  }
  return null;
}

export interface LocalIsoGitFsOptions {
  /**
   * The `core.autocrlf` the user's global git config would give (`'true'`, `'input'`), or `null`. Read on every read of
   * `.git/config`, so it can change while the repository is open. The repository's own setting still wins, as in git.
   */
  readonly autocrlf?: () => string | null;
  /** Refuse every write (`READ_ONLY`): reads, and folders whose git the browser may not change. */
  readonly readOnly?: boolean;
  /** Writes in the git folder ask it first (the write phase's `index.lock`, D-61). */
  readonly guard?: LocalGitWriteGuard;
}

/** What a git write in a local folder checks before it changes the git folder ({@link createLocalIsoGitFs}). */
export interface LocalGitWriteGuard {
  /** Before every write, removal or new folder in `.git` (`path` as isomorphic-git names it): throw to refuse it. */
  beforeWrite(path: string): Promise<void>;
  /** After the index was written, with its new bytes. */
  afterIndexWrite?(bytes: Uint8Array): void;
}

/**
 * isomorphic-git's file system client for a repository in a local folder (see the module comment): `fs` with the
 * index read as version 3 when git wrote version 4, `core.autocrlf` from {@link LocalIsoGitFsOptions.autocrlf} put
 * before the repository's own config (isomorphic-git takes the last value, so the repository's own setting wins). With
 * `readOnly` every write is refused; otherwise writes in `.git` ask {@link LocalIsoGitFsOptions.guard} first. Neither
 * change is ever written back: the index is written as isomorphic-git writes it (version 2 or 3), and a config written
 * back loses the added `core.autocrlf` lines (`IO_ERROR` if they are not where they were put).
 */
export function createLocalIsoGitFs(fs: IsoGitFs, o: LocalIsoGitFsOptions = {}): IsoGitFs {
  const p = fs.promises;
  const refuse = (path: string) => Promise.reject(new GitEditError('READ_ONLY', `"${path}" is in a folder the browser only reads.`, { details: { path } }));
  const norm = (path: string) => `/${path.replace(/^\/+/, '')}`;
  // The `core.autocrlf` lines the last read of `.git/config` put before the repository's own (never written back).
  let added: string | null = null;
  const inGit = (path: string) => norm(path).startsWith('/.git/');
  const guarded = async (path: string) => {
    if (o.guard && inGit(path)) await o.guard.beforeWrite(norm(path));
  };
  const writes: Partial<IsoGitFs['promises']> = o.readOnly
    ? {
        writeFile: (path: string) => refuse(path),
        unlink: (path: string) => refuse(path),
        mkdir: (path: string) => refuse(path),
        rmdir: (path: string) => refuse(path),
        symlink: (_target: string, path: string) => refuse(path),
      }
    : {
        async writeFile(path, data, opts) {
          const at = norm(path);
          await guarded(at);
          let bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
          if (at === '/.git/config' && added !== null) {
            // isomorphic-git writes back what it read: the lines added for the browser stay out of the folder.
            const text = new TextDecoder().decode(bytes);
            if (!text.startsWith(added)) throw new GitEditError('IO_ERROR', 'The repository settings could not be written safely.', { details: { path: at } });
            bytes = new TextEncoder().encode(text.slice(added.length));
          }
          await p.writeFile(path, bytes, opts);
          if (at === '/.git/index') o.guard?.afterIndexWrite?.(bytes);
        },
        async unlink(path) {
          await guarded(path);
          return p.unlink(path);
        },
        async mkdir(path, opts) {
          await guarded(path);
          return p.mkdir(path, opts);
        },
        async rmdir(path) {
          await guarded(path);
          return p.rmdir(path);
        },
      };
  return {
    promises: {
      ...p,
      async readFile(path, opts) {
        const at = norm(path);
        if (at === '/.git/index') {
          const raw = await p.readFile(path);
          const bytes = typeof raw === 'string' ? new TextEncoder().encode(raw) : raw;
          const v3 = await indexV4AsV3(bytes);
          return v3 ?? raw;
        }
        if (at === '/.git/config') {
          const value = o.autocrlf?.() ?? null;
          added = value === null ? null : `[core]\n\tautocrlf = ${value}\n`;
          if (value !== null) {
            const own = await p.readFile(path, 'utf8').catch((e: { code?: string }) => {
              if (e.code === 'ENOENT') return '';
              throw e;
            });
            const text = `${added}${typeof own === 'string' ? own : new TextDecoder().decode(own)}`;
            const wantsText = opts === 'utf8' || (typeof opts === 'object' && opts?.encoding === 'utf8');
            return wantsText ? text : new TextEncoder().encode(text);
          }
        }
        return p.readFile(path, opts);
      },
      ...writes,
    },
  };
}

/** Text with a CR LF pair, as git counts it for `core.autocrlf` (no NUL in the first 8000 bytes, no lone CR). */
function crlfText(b: Uint8Array): boolean {
  const head = b.subarray(0, 8000);
  if (head.includes(0)) return false;
  let crlf = 0;
  for (let i = 0; i < b.length; i++) {
    if (b[i] !== 13) continue;
    if (b[i + 1] !== 10) return false; // a lone CR: git does not convert the file
    crlf++;
  }
  return crlf > 0;
}

/**
 * Of the tracked files `entries` lists as changed in the worktree, those whose only change against the index is CRLF
 * where the index has LF: what `git status` would not show with `core.autocrlf=true`. `checked` counts the files looked
 * at; the caller decides from the share whether the folder was checked out with CRLF (`host` of the web app).
 */
export async function lineEndingOnlyChanges(
  fs: IsoGitFs,
  entries: readonly StatusEntry[],
  o: { readonly limit?: number } = {},
): Promise<{ readonly checked: number; readonly paths: readonly string[] }> {
  const limit = o.limit ?? 200;
  const paths: string[] = [];
  let checked = 0;
  for (const e of entries) {
    if (checked >= limit) break;
    if (e.kind !== 'tracked' || e.worktree !== 'modified' || !e.indexOid) continue;
    checked++;
    const raw = await fs.promises.readFile(`/${e.path}`).catch(() => null);
    if (raw === null || typeof raw === 'string' || !crlfText(raw)) continue;
    const lf = new Uint8Array(raw.length);
    let j = 0;
    for (let i = 0; i < raw.length; i++) if (!(raw[i] === 13 && raw[i + 1] === 10)) lf[j++] = raw[i]!;
    const { oid } = await iso.hashBlob({ object: lf.subarray(0, j) });
    if (oid === e.indexOid) paths.push(e.path);
  }
  return { checked, paths };
}

/**
 * Whether `lineEndingOnlyChanges` says the folder was checked out with CRLF: at least `minFiles` (default 3) files
 * differ only in CRLF, and they are at least 80% of the changed files looked at. A checkout made with CRLF changes
 * every text file, so the share is high; a few files an editor saved with CRLF on purpose stay changes, as in git. On
 * Windows, where Git for Windows sets `core.autocrlf=true`, one file is enough (a repository of one or two pages).
 */
export function looksLikeCrlfCheckout(r: { readonly checked: number; readonly paths: readonly string[] }, o: { readonly minFiles?: number } = {}): boolean {
  return r.paths.length >= Math.max(1, o.minFiles ?? 3) && r.paths.length * 5 >= r.checked * 4;
}
