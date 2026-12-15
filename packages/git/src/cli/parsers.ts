import { GitEditError, type RelPath } from '@gitedit/platform';
import type {
  BlameRange,
  BranchInfo,
  ChangeStatus,
  CommitInfo,
  ConflictKind,
  FileChange,
  FileState,
  StashEntry,
  StatusEntry,
  TagInfo,
  UpstreamState,
  WorktreeInfo,
} from '../types';
import { nfc, splitLines, splitNul, utf8 } from './util';

/**
 * Pure parsers for git's machine-readable output (IMPLEMENTATION 3.7 "Commands"). Each takes the raw stdout bytes
 * of exactly the command named in its TSDoc. Paths are NFC-normalized RelPaths (worktree-relative).
 */

const asText = (stdout: Uint8Array | string): string => (typeof stdout === 'string' ? stdout : utf8(stdout));

// --- status --------------------------------------------------------------------------------------------------------

const STATE_LETTER: Readonly<Record<string, FileState>> = {
  '.': 'unmodified',
  M: 'modified',
  T: 'type-changed',
  A: 'added',
  D: 'deleted',
  R: 'renamed',
  C: 'copied',
  U: 'unmerged',
};

/** Conflict kind from a porcelain `XY` pair of an unmerged entry (`git status` short-format table). */
export function conflictKindFromXY(xy: string): ConflictKind {
  switch (xy) {
    case 'DD':
      return 'both-deleted';
    case 'AU':
      return 'added-by-us';
    case 'UD':
      return 'deleted-by-them';
    case 'UA':
      return 'added-by-them';
    case 'DU':
      return 'deleted-by-us';
    case 'AA':
      return 'both-added';
    default:
      return 'both-modified';
  }
}

/** Conflict kind from the index stages present for a path (1 = base, 2 = ours, 3 = theirs). */
export function conflictKindFromStages(stages: ReadonlySet<number>): ConflictKind {
  const b = stages.has(1);
  const o = stages.has(2);
  const t = stages.has(3);
  if (b && o && t) return 'both-modified';
  if (!b && o && t) return 'both-added';
  if (b && o && !t) return 'deleted-by-them';
  if (b && !o && t) return 'deleted-by-us';
  if (!b && o && !t) return 'added-by-us';
  if (!b && !o && t) return 'added-by-them';
  return 'both-deleted';
}

export interface StatusBranchHeader {
  oid: string | null;
  head: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
}

/**
 * Parses `git status --porcelain=v2 -z --branch`. Returns branch headers and entries. Handles types `1` (changed),
 * `2` (renamed/copied: the original path follows as the next NUL field), `u` (unmerged, with conflict kind
 * from XY), `?` (untracked) and `!` (ignored). Paths are NFC-normalized.
 */
export function parseStatusV2(stdout: Uint8Array | string): { branch: StatusBranchHeader; entries: StatusEntry[] } {
  const fields = splitNul(asText(stdout));
  const branch: StatusBranchHeader = { oid: null, head: null, upstream: null, ahead: 0, behind: 0 };
  const entries: StatusEntry[] = [];
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i]!;
    const type = f[0];
    if (type === '#') {
      const m = /^# (branch\.[a-z]+) (.*)$/.exec(f);
      if (!m) continue;
      const [, key, value] = m as unknown as [string, string, string];
      if (key === 'branch.oid') branch.oid = value === '(initial)' ? null : value;
      else if (key === 'branch.head') branch.head = value === '(detached)' ? null : value;
      else if (key === 'branch.upstream') branch.upstream = value;
      else if (key === 'branch.ab') {
        const ab = /^\+(\d+) -(\d+)$/.exec(value);
        if (ab) {
          branch.ahead = Number(ab[1]);
          branch.behind = Number(ab[2]);
        }
      }
      continue;
    }
    if (type === '1') {
      // 1 XY sub mH mI mW hH hI path
      const p = splitFields(f, 9);
      const xy = p[1]!;
      entries.push({
        path: nfc(p[8]!),
        kind: 'tracked',
        index: STATE_LETTER[xy[0]!] ?? 'unmodified',
        worktree: STATE_LETTER[xy[1]!] ?? 'unmodified',
        headOid: p[6]!,
        indexOid: p[7]!,
        ...submoduleOf(p[2]!),
      });
    } else if (type === '2') {
      // 2 XY sub mH mI mW hH hI Xscore path \0 origPath
      const p = splitFields(f, 10);
      const xy = p[1]!;
      const origPath = fields[++i] ?? '';
      entries.push({
        path: nfc(p[9]!),
        origPath: nfc(origPath),
        kind: 'tracked',
        index: STATE_LETTER[xy[0]!] ?? 'unmodified',
        worktree: STATE_LETTER[xy[1]!] ?? 'unmodified',
        score: Number(p[8]!.slice(1)),
        headOid: p[6]!,
        indexOid: p[7]!,
        ...submoduleOf(p[2]!),
      });
    } else if (type === 'u') {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      const p = splitFields(f, 11);
      entries.push({
        path: nfc(p[10]!),
        kind: 'unmerged',
        index: 'unmerged',
        worktree: 'unmerged',
        conflict: conflictKindFromXY(p[1]!),
        ...submoduleOf(p[2]!),
      });
    } else if (type === '?') {
      // With --untracked-files=all a folder is listed (with its slash) only when git does not look into it: a
      // repository of its own, not a submodule. Its path has no slash, as every RelPath.
      const p = f.slice(2);
      if (p.endsWith('/')) entries.push({ path: nfc(p.slice(0, -1)), kind: 'untracked', index: 'unmodified', worktree: 'added', nestedRepository: true });
      else entries.push({ path: nfc(p), kind: 'untracked', index: 'unmodified', worktree: 'added' });
    } else if (type === '!') {
      entries.push({ path: nfc(f.slice(2)), kind: 'ignored', index: 'unmodified', worktree: 'unmodified' });
    }
  }
  return { branch, entries };
}

/** The `<sub>` field of a status entry: `N...` for a file, `S<c><m><u>` for a submodule (`C`, `M`, `U` or `.`). */
function submoduleOf(sub: string): Pick<StatusEntry, 'submodule' | 'submoduleChanges'> {
  if (!sub.startsWith('S')) return {};
  return { submodule: true, submoduleChanges: { commit: sub[1] === 'C', modified: sub[2] === 'M', untracked: sub[3] === 'U' } };
}

/** Splits `s` on single spaces into exactly `n` fields; the last field keeps any remaining spaces (paths). */
function splitFields(s: string, n: number): string[] {
  const out: string[] = [];
  let start = 0;
  for (let k = 0; k < n - 1; k++) {
    const sp = s.indexOf(' ', start);
    if (sp < 0) throw new GitEditError('PARSE_ERROR', 'Unexpected git output.', { details: { line: s.slice(0, 200) } });
    out.push(s.slice(start, sp));
    start = sp + 1;
  }
  out.push(s.slice(start));
  return out;
}

// --- raw diff ------------------------------------------------------------------------------------------------------

/**
 * Parses `diff-tree -r -z --raw -M [--numstat]` output (also `diff-index` / `diff-files` with `-z --raw`). With
 * `--numstat`, the numstat records that follow the raw records are merged into the entries (`additions`,
 * `deletions`, `binary`). Zero oids (working-tree side) are omitted.
 */
export function parseRawDiff(stdout: Uint8Array | string): FileChange[] {
  const f = splitNul(asText(stdout));
  const out: (FileChange & { additions?: number; deletions?: number; binary?: boolean })[] = [];
  const byPath = new Map<string, number>();
  let i = 0;
  while (i < f.length) {
    const head = f[i]!;
    if (head.startsWith(':')) {
      // :oldmode newmode oldoid newoid status[score]
      const m = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])(\d*)$/.exec(head);
      if (!m) throw new GitEditError('PARSE_ERROR', 'Unexpected diff output.', { details: { line: head.slice(0, 200) } });
      const letter = m[5]!;
      const status: ChangeStatus = letter === 'X' ? 'M' : (letter as ChangeStatus);
      const twoPaths = letter === 'R' || letter === 'C';
      const p1 = nfc(f[i + 1] ?? '');
      const p2 = twoPaths ? nfc(f[i + 2] ?? '') : undefined;
      i += twoPaths ? 3 : 2;
      const oldOid = m[3]!;
      const newOid = m[4]!;
      const entry: FileChange = {
        status,
        path: p2 ?? p1,
        ...(p2 !== undefined ? { oldPath: p1 } : {}),
        ...(m[6] ? { similarity: Number(m[6]) } : {}),
        ...(/^0+$/.test(oldOid) ? {} : { oldOid }),
        ...(/^0+$/.test(newOid) ? {} : { newOid }),
        ...(m[1] !== '000000' ? { oldMode: m[1]! } : {}),
        ...(m[2] !== '000000' ? { newMode: m[2]! } : {}),
      };
      // `diff-files` reports an unmerged path twice (a `U` record, then one against stage 2): keep one `U` entry.
      const prev = byPath.get(entry.path);
      if (prev !== undefined && (out[prev]!.status === 'U' || entry.status === 'U')) {
        const [u, other] = out[prev]!.status === 'U' ? [out[prev]!, entry] : [entry, out[prev]!];
        const { status: _s, path: _p, ...rest } = other;
        out[prev] = { ...rest, ...u, status: 'U' };
        continue;
      }
      byPath.set(entry.path, out.length);
      out.push(entry);
      continue;
    }
    // numstat: "added\tdeleted\tpath" or "added\tdeleted\t" + \0 old \0 new
    const n = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(head);
    if (!n) {
      i++;
      continue;
    }
    let path: string;
    if (n[3] === '') {
      path = nfc(f[i + 2] ?? '');
      i += 3;
    } else {
      path = nfc(n[3]!);
      i += 1;
    }
    const idx = byPath.get(path);
    if (idx === undefined) continue;
    const binary = n[1] === '-' || n[2] === '-';
    out[idx] = { ...out[idx]!, additions: binary ? 0 : Number(n[1]), deletions: binary ? 0 : Number(n[2]), ...(binary ? { binary: true } : {}) };
  }
  return out;
}

// --- log -----------------------------------------------------------------------------------------------------------

/** Record separator format used by `log` (`%x1e` between commits, `%x00` between fields). */
export const LOG_FORMAT = '%x1e%H%x00%P%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%s%x00%b%x00';
export const LOG_FIELDS = 10;

/**
 * Parses `git log -z --format=LOG_FORMAT [--name-status] [--follow]`. With `--name-status` each commit gets
 * `changes`; with `followPath` (the path passed to `--follow`) `pathAtCommit` is set from the rename chain.
 */
export function parseLog(stdout: Uint8Array | string, o: { followPath?: RelPath } = {}): CommitInfo[] {
  const out: CommitInfo[] = [];
  const s = new LogRecordSplitter();
  for (const rec of [...s.push(asText(stdout)), ...s.end()]) {
    if (rec === '' || rec === '\0' || rec === '\n') continue;
    const c = parseLogRecord(rec);
    if (c) out.push(c);
  }
  return o.followPath ? withPathAtCommit(out, o.followPath) : out;
}

/**
 * Whether the text after a `\x1e` starts a log record: a full SHA-1 or SHA-256 oid followed by NUL. `null` when more
 * bytes are needed to decide (only before the end of the stream).
 */
function isLogRecordStart(ahead: string, final: boolean): boolean | null {
  const hex = /^[0-9a-f]*/.exec(ahead)![0].length;
  if (ahead.length > hex) return (hex === 40 || hex === 64) && ahead[hex] === '\0';
  if (hex > 64) return false;
  return final ? false : null;
}

/**
 * Incremental splitter for `LOG_FORMAT` output (records start with `\x1e<oid>\0`). Commit messages may contain any
 * byte except NUL, including `\x1e`: the header's {@link LOG_FIELDS} NUL-terminated fields (subject and body among
 * them) are skipped before looking for the next record start, so a message never splits a record.
 */
export class LogRecordSplitter {
  #buf = '';

  /** Adds decoded text; returns the records completed so far (without the leading `\x1e`). */
  push(text: string): string[] {
    this.#buf += text;
    return this.#drain(false);
  }

  /** End of output: returns the remaining records. */
  end(): string[] {
    const out = this.#drain(true);
    const rest = this.#buf;
    this.#buf = '';
    if (rest.length > 0) out.push(rest.startsWith('\x1e') ? rest.slice(1) : rest);
    return out;
  }

  #drain(final: boolean): string[] {
    const out: string[] = [];
    for (;;) {
      const buf = this.#buf;
      const lead = buf.startsWith('\x1e') ? 1 : 0;
      let from = lead;
      for (let n = 0; n < LOG_FIELDS; n++) {
        const z = buf.indexOf('\0', from);
        if (z < 0) return out;
        from = z + 1;
      }
      for (;;) {
        const i = buf.indexOf('\x1e', from);
        if (i < 0) return out;
        const start = isLogRecordStart(buf.slice(i + 1, i + 66), final);
        if (start === null) return out;
        if (start) {
          out.push(buf.slice(lead, i));
          this.#buf = buf.slice(i);
          break;
        }
        from = i + 1;
      }
    }
  }
}

/** Parses one `\x1e`-separated record (without the separator). Exposed for the streaming reader. */
export function parseLogRecord(rec: string): CommitInfo | null {
  const fields: string[] = [];
  let start = 0;
  for (let k = 0; k < LOG_FIELDS; k++) {
    const z = rec.indexOf('\0', start);
    if (z < 0) return null;
    fields.push(rec.slice(start, z));
    start = z + 1;
  }
  const [oid, parents, an, ae, ad, cn, ce, cd, subject, body] = fields as [string, string, string, string, string, string, string, string, string, string];
  const rest = splitNul(rec.slice(start).replace(/^[\0\n]+/, ''));
  const changes: FileChange[] = [];
  for (let i = 0; i < rest.length;) {
    const st = rest[i]!.replace(/^\n+/, '');
    const m = /^([ACDMRTUX])(\d*)$/.exec(st);
    if (!m) {
      i++;
      continue;
    }
    const letter = m[1]!;
    const two = letter === 'R' || letter === 'C';
    const p1 = nfc(rest[i + 1] ?? '');
    const p2 = two ? nfc(rest[i + 2] ?? '') : undefined;
    i += two ? 3 : 2;
    changes.push({
      status: (letter === 'X' ? 'M' : letter) as ChangeStatus,
      path: p2 ?? p1,
      ...(p2 !== undefined ? { oldPath: p1 } : {}),
      ...(m[2] ? { similarity: Number(m[2]) } : {}),
    });
  }
  return {
    oid,
    parents: parents === '' ? [] : parents.split(' '),
    subject,
    body: body.replace(/\n+$/, ''),
    author: { name: an, email: ae, date: isoOffset(ad) },
    committer: { name: cn, email: ce, date: isoOffset(cd) },
    ...(rest.length > 0 ? { changes } : {}),
  };
}

/** Fills `pathAtCommit` walking from newest to oldest, switching to `oldPath` after each rename of the followed file. */
export function withPathAtCommit(commits: readonly CommitInfo[], path: RelPath): CommitInfo[] {
  let current = path;
  return commits.map((c) => {
    const ch = c.changes?.find((x) => x.path === current) ?? c.changes?.[0];
    const at = ch?.path ?? current;
    const next = ch && (ch.status === 'R' || ch.status === 'C') && ch.oldPath ? ch.oldPath : at;
    current = next;
    return { ...c, pathAtCommit: at };
  });
}

// --- refs ----------------------------------------------------------------------------------------------------------

/** `for-each-ref` format used by `branches()` (fields NUL-separated, records end with `\x1e` + newline). */
export const FOR_EACH_REF_FORMAT =
  '%(refname)%00%(objectname)%00%(HEAD)%00%(upstream)%00%(upstream:remotename)%00%(upstream:track,nobracket)%00%(committerdate:iso-strict)%00%(authorname)%00%(subject)%00%(symref)%00%(worktreepath)%1e';

/** Parses `ahead 2, behind 1` / `ahead 2` / `behind 3` / `gone` / `` (from `%(upstream:track,nobracket)`). */
export function parseTrack(track: string): { ahead: number; behind: number; gone: boolean } {
  if (track.trim() === 'gone') return { ahead: 0, behind: 0, gone: true };
  const a = /ahead (\d+)/.exec(track);
  const b = /behind (\d+)/.exec(track);
  return { ahead: a ? Number(a[1]) : 0, behind: b ? Number(b[1]) : 0, gone: false };
}

/** Short name of a branch ref (`refs/heads/x` -> `x`, `refs/remotes/origin/x` -> `origin/x`). */
export function shortRefName(ref: string): string {
  if (ref.startsWith('refs/heads/')) return ref.slice(11);
  if (ref.startsWith('refs/remotes/')) return ref.slice(13);
  if (ref.startsWith('refs/tags/')) return ref.slice(10);
  return ref;
}

/** Branch name from a MERGE_MSG first line (`Merge branch 'main' into x`, `Merge remote-tracking branch 'origin/main'`). */
export function labelFromMergeMsg(msg: string): string | null {
  const first = msg.split('\n')[0] ?? '';
  // "Merge branch 'main' of <url>" (pull) names the remote's branch: let the caller find the remote-tracking ref.
  if (/^Merge (?:branch|tag)(?:es)? '[^']+' of /.test(first)) return null;
  const m = /^Merge (?:remote-tracking )?branch(?:es)? '([^']+)'/.exec(first) ?? /^Merge tag '([^']+)'/.exec(first);
  if (m) return m[1]!;
  const c = /^Merge commit '([0-9a-f]+)'/.exec(first);
  return c ? c[1]!.slice(0, 7) : null;
}

/** Remote name of a remote-tracking ref, given the configured remotes (longest match; names may contain `/`). */
export function remoteOfRef(ref: string, remotes: readonly string[]): string | undefined {
  const short = shortRefName(ref);
  let best: string | undefined;
  for (const r of remotes) if (short.startsWith(`${r}/`) && (!best || r.length > best.length)) best = r;
  return best ?? short.split('/')[0];
}

/**
 * Parses `git worktree list --porcelain -z`: attribute lines end in NUL, an empty field ends each worktree. The first
 * worktree is the main one.
 */
export function parseWorktreeList(stdout: Uint8Array | string): WorktreeInfo[] {
  const out: WorktreeInfo[] = [];
  let cur: { path: string; head: string | null; branch: string | null; locked: boolean; missing: boolean } | null = null;
  const end = () => {
    if (cur) out.push({ ...cur, isMain: out.length === 0 });
    cur = null;
  };
  for (const field of asText(stdout).split('\0')) {
    if (field === '') {
      end();
      continue;
    }
    const space = field.indexOf(' ');
    const key = space < 0 ? field : field.slice(0, space);
    const value = space < 0 ? '' : field.slice(space + 1);
    if (key === 'worktree') {
      end();
      cur = { path: value, head: null, branch: null, locked: false, missing: false };
    } else if (cur && key === 'HEAD') cur.head = value;
    else if (cur && key === 'branch') cur.branch = shortRefName(value);
    else if (cur && key === 'locked') cur.locked = true;
    else if (cur && key === 'prunable') cur.missing = true;
  }
  end();
  return out;
}

/**
 * Parses `for-each-ref --format=FOR_EACH_REF_FORMAT refs/heads [refs/remotes]` output used by `branches()`. Symrefs
 * (`origin/HEAD`) are skipped; local branches checked out in another worktree get `worktreePath`.
 */
export function parseForEachRef(stdout: Uint8Array | string, remotes: readonly string[] = []): BranchInfo[] {
  const out: BranchInfo[] = [];
  for (const raw of asText(stdout).split('\x1e')) {
    const rec = raw.replace(/^\n/, '');
    if (rec === '') continue;
    const [ref, oid, head, upstreamRef, upstreamRemote, track, date, authorName, subject, symref, worktreePath] = rec.split('\0') as string[];
    if (!ref || !oid || symref) continue;
    const local = ref.startsWith('refs/heads/');
    if (!local && !ref.startsWith('refs/remotes/')) continue;
    let upstream: UpstreamState | undefined;
    if (local && upstreamRef) {
      const t = parseTrack(track ?? '');
      upstream = { name: shortRefName(upstreamRef), remote: upstreamRemote || remoteOfRef(upstreamRef, remotes) || '', ...t };
    }
    const remote = local ? undefined : remoteOfRef(ref, remotes);
    out.push({
      name: shortRefName(ref),
      ref,
      kind: local ? 'local' : 'remote',
      isCurrent: head === '*',
      oid,
      ...(upstream ? { upstream } : {}),
      ...(remote !== undefined ? { remote } : {}),
      // `%(worktreepath)` also names this worktree for its own branch (`%(HEAD)` = `*`).
      ...(local && worktreePath && head !== '*' ? { worktreePath } : {}),
      lastCommit: { date: isoOffset(date ?? ''), authorName: authorName ?? '', subject: subject ?? '' },
    });
  }
  return out;
}

/** `for-each-ref` format used by `tags()`. */
export const TAG_FORMAT = '%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(creatordate:iso-strict)%1e';

export function parseTags(stdout: Uint8Array | string): TagInfo[] {
  const out: TagInfo[] = [];
  for (const raw of asText(stdout).split('\x1e')) {
    const rec = raw.replace(/^\n/, '');
    if (rec === '') continue;
    const [ref, oid, type, peeled, date] = rec.split('\0') as string[];
    if (!ref || !oid) continue;
    const annotated = type === 'tag';
    out.push({ name: shortRefName(ref), oid, target: annotated && peeled ? peeled : oid, annotated, date: isoOffset(date ?? '') });
  }
  return out;
}

// --- index ---------------------------------------------------------------------------------------------------------

export interface IndexEntry {
  path: RelPath;
  oid: string;
  mode: string;
  stage: 0 | 1 | 2 | 3;
}

/** Parses `ls-files -s -z` / `ls-files -u -z` (`<mode> <oid> <stage>\t<path>`). */
export function parseLsFilesStage(stdout: Uint8Array | string): IndexEntry[] {
  const out: IndexEntry[] = [];
  for (const rec of splitNul(asText(stdout))) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const [mode, oid, stage] = rec.slice(0, tab).split(' ') as [string, string, string];
    out.push({ path: nfc(rec.slice(tab + 1)), oid, mode, stage: Number(stage) as 0 | 1 | 2 | 3 });
  }
  return out;
}

/** Parses `ls-tree -r -z` (`<mode> <type> <oid>\t<path>`). */
export function parseLsTree(stdout: Uint8Array | string, prefix = ''): { path: RelPath; oid: string; mode: string; type: string }[] {
  const out: { path: RelPath; oid: string; mode: string; type: string }[] = [];
  for (const rec of splitNul(asText(stdout))) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, oid] = rec.slice(0, tab).split(' ') as [string, string, string];
    const p = nfc(rec.slice(tab + 1));
    out.push({ path: prefix ? `${prefix}/${p}` : p, oid, mode, type });
  }
  return out;
}

// --- merge-tree ----------------------------------------------------------------------------------------------------

export interface MergeTreeParsed {
  treeOid: string;
  /** Conflicted stages (`<mode> <oid> <stage>\t<path>`), empty when clean. */
  stages: IndexEntry[];
  messages: { paths: RelPath[]; type: string; message: string }[];
}

/** Parses `git merge-tree --write-tree -z --messages <a> <b>` (without `--name-only`). */
export function parseMergeTree(stdout: Uint8Array | string): MergeTreeParsed {
  const text = asText(stdout);
  const firstNul = text.indexOf('\0');
  const treeOid = (firstNul < 0 ? text : text.slice(0, firstNul)).trim();
  const rest = firstNul < 0 ? '' : text.slice(firstNul + 1);
  // Conflicted file info, then an empty field, then messages.
  const sep = rest.indexOf('\0\0');
  const stagesText = rest.startsWith('\0') ? '' : sep < 0 ? rest : rest.slice(0, sep + 1);
  const msgText = rest.startsWith('\0') ? rest.slice(1) : sep < 0 ? '' : rest.slice(sep + 2);
  const stages = parseLsFilesStage(stagesText);
  const messages: MergeTreeParsed['messages'] = [];
  const f = msgText.split('\0');
  for (let i = 0; i < f.length;) {
    const countText = f[i];
    if (countText === undefined || countText === '' || !/^\d+$/.test(countText)) break;
    const n = Number(countText);
    const paths = f.slice(i + 1, i + 1 + n).map(nfc);
    const type = f[i + 1 + n] ?? '';
    const message = (f[i + 2 + n] ?? '').replace(/\n$/, '');
    messages.push({ paths, type, message });
    i += n + 3;
  }
  return { treeOid, stages, messages };
}

// --- attributes ----------------------------------------------------------------------------------------------------

/** One answer of `git check-attr -z`: the path as given, the attribute, and `set`, `unset`, `unspecified` or the value. */
export interface CheckAttrRow {
  readonly path: string;
  readonly attr: string;
  readonly value: string;
}

/** Parses `git check-attr -z` (also with `--stdin`): `<path> NUL <attribute> NUL <value> NUL` per path and attribute, in input order. */
export function parseCheckAttr(stdout: Uint8Array | string): CheckAttrRow[] {
  const f = splitNul(asText(stdout));
  const out: CheckAttrRow[] = [];
  for (let i = 0; i + 2 < f.length; i += 3) out.push({ path: f[i]!, attr: f[i + 1]!, value: f[i + 2]! });
  return out;
}

/** The length of git's conflict markers in a file without a `conflict-marker-size` attribute, or with one git does not take. */
export const DEFAULT_CONFLICT_MARKER_SIZE = 7;

/**
 * The length of the conflict markers git's merges write into a file (FR-GIT-07, FR-CHECK-18), from the value
 * `git check-attr` prints for its `conflict-marker-size` attribute: `null` for `unspecified` (no attribute; git writes
 * {@link DEFAULT_CONFLICT_MARKER_SIZE}). As git reads it (`ll_merge_marker_size`, git 2.49): a value that is a whole
 * number from 1 to 2^31 - 1 is the length (`+9`, `00012` and lengths below seven too); any other value makes git warn
 * "invalid marker-size" and write seven: `set` (the attribute without a value), `unset` (`-conflict-marker-size`), an
 * empty value, `0`, `-2`, `abc`, `12abc` and numbers too large for an `int`.
 */
export function conflictMarkerSize(value: string): number | null {
  if (value === 'unspecified') return null;
  // `strtol` in base 10 over the whole value: leading white space, a sign, digits and nothing after them.
  const m = /^[\t\n\v\f\r ]*([+-]?)(\d+)$/.exec(value);
  const n = m ? Number(m[2]) : 0;
  return m && m[1] !== '-' && n >= 1 && n <= 0x7fffffff ? n : DEFAULT_CONFLICT_MARKER_SIZE;
}

// --- remotes -------------------------------------------------------------------------------------------------------

/** Parses `git remote -v`. */
export function parseRemoteVerbose(stdout: Uint8Array | string): { name: string; fetchUrl: string; pushUrl: string }[] {
  const map = new Map<string, { name: string; fetchUrl: string; pushUrl: string }>();
  for (const line of splitLines(asText(stdout))) {
    const m = /^(\S+)\t(.*) \((fetch|push)\)$/.exec(line);
    if (!m) continue;
    const e = map.get(m[1]!) ?? { name: m[1]!, fetchUrl: '', pushUrl: '' };
    if (m[3] === 'fetch') e.fetchUrl = m[2]!;
    else e.pushUrl = m[2]!;
    map.set(m[1]!, e);
  }
  return [...map.values()].map((e) => ({ ...e, pushUrl: e.pushUrl || e.fetchUrl }));
}

export interface PushRefStatus {
  flag: ' ' | '+' | '-' | '*' | '!' | '=';
  from: string;
  to: string;
  summary: string;
  reason?: string;
}

/**
 * `[rejected] (fetch first)` as its summary and reason: the reason runs from the first ` (` to a `)` that ends the
 * line. Without a regex (`/^(.*?)(?: \((.*)\))?$/` was polynomial on long lines of ` (a`, CodeQL).
 */
function splitPushSummary(text: string): { summary: string; reason: string | undefined } {
  const open = text.endsWith(')') ? text.indexOf(' (') : -1;
  return open < 0 ? { summary: text, reason: undefined } : { summary: text.slice(0, open), reason: text.slice(open + 2, -1) };
}

/** Parses `git push --porcelain` stdout (`<flag>\t<from>:<to>\t<summary> (<reason>)`). */
export function parsePushPorcelain(stdout: Uint8Array | string): { url: string | null; refs: PushRefStatus[] } {
  let url: string | null = null;
  const refs: PushRefStatus[] = [];
  for (const line of splitLines(asText(stdout))) {
    if (line.startsWith('To ')) {
      url = line.slice(3);
      continue;
    }
    const m = /^([ +\-*!=])\t([^\t]*)\t(.*)$/.exec(line);
    if (!m) continue;
    const colon = m[2]!.lastIndexOf(':');
    const { summary, reason } = splitPushSummary(m[3]!);
    refs.push({
      flag: m[1] as PushRefStatus['flag'],
      from: colon >= 0 ? m[2]!.slice(0, colon) : m[2]!,
      to: colon >= 0 ? m[2]!.slice(colon + 1) : m[2]!,
      summary,
      ...(reason ? { reason } : {}),
    });
  }
  return { url, refs };
}

/** Parses `git fetch --porcelain` stdout (`<flag> <old> <new> <ref>`; git 2.41+). */
export function parseFetchPorcelain(stdout: Uint8Array | string): { flag: string; ref: string; from: string | null; to: string | null }[] {
  const out: { flag: string; ref: string; from: string | null; to: string | null }[] = [];
  for (const line of splitLines(asText(stdout))) {
    const m = /^(.) ([0-9a-f]+) ([0-9a-f]+) (.+)$/.exec(line);
    if (!m) continue;
    out.push({ flag: m[1]!, from: /^0+$/.test(m[2]!) ? null : m[2]!, to: /^0+$/.test(m[3]!) ? null : m[3]!, ref: m[4]! });
  }
  return out;
}

/** Diff of two `refname oid` snapshots (fetch fallback for git < 2.41). */
export function diffRefSnapshots(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): { ref: string; from: string | null; to: string | null }[] {
  const out: { ref: string; from: string | null; to: string | null }[] = [];
  for (const [ref, to] of after) {
    const from = before.get(ref) ?? null;
    if (from !== to) out.push({ ref, from, to });
  }
  for (const [ref, from] of before) if (!after.has(ref)) out.push({ ref, from, to: null });
  return out.sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
}

// --- progress ------------------------------------------------------------------------------------------------------

const PHASES: readonly [RegExp, string][] = [
  [/^enumerating objects/i, 'enumerating'],
  [/^counting objects/i, 'counting'],
  [/^compressing objects/i, 'compressing'],
  [/^receiving objects/i, 'receiving'],
  [/^resolving deltas/i, 'resolving'],
  [/^writing objects/i, 'writing'],
  [/^updating files/i, 'checkout'],
  [/^checking out files/i, 'checkout'],
  [/^filtering content/i, 'filtering'],
  [/^updating index flags/i, 'checkout'],
];

/** Parses one `--progress` line (`Receiving objects:  45% (9/20), 1.2 MiB | 1.0 MiB/s`). `null` for other lines. */
export function parseProgressLine(line: string): { phase: string; percent?: number; completed?: number; total?: number; message: string } | null {
  const text = line.replace(/^remote:\s*/, '').trim();
  const m = /^([A-Za-z][A-Za-z ]+?):\s+(?:(\d+)%\s+\((\d+)\/(\d+)\)|(\d+))/.exec(text);
  if (!m) return null;
  const label = m[1]!;
  const phase = PHASES.find(([re]) => re.test(label))?.[1] ?? label.toLowerCase().replace(/\s+/g, '-');
  return {
    phase,
    ...(m[2] !== undefined ? { percent: Number(m[2]), completed: Number(m[3]), total: Number(m[4]) } : { completed: Number(m[5]) }),
    message: text.replace(/,\s*done\.?$/, ''),
  };
}

// --- stash ---------------------------------------------------------------------------------------------------------

/** `git stash list` format: oid, reflog subject, committer date. */
export const STASH_FORMAT = '%H%x00%gs%x00%cI%x1e';

/** Prefix of GitEdit's own stash messages. */
export const GITEDIT_STASH_TAG = 'GitEdit:';

export function parseStashList(stdout: Uint8Array | string): StashEntry[] {
  const out: StashEntry[] = [];
  for (const raw of asText(stdout).split('\x1e')) {
    const rec = raw.replace(/^\n/, '');
    if (rec === '') continue;
    const [oid, subject, date] = rec.split('\0') as [string, string, string];
    const m = /^(?:WIP on|On) (.+?): (.*)$/s.exec(subject ?? '');
    const branch = m ? (m[1] === '(no branch)' ? null : m[1]!) : null;
    const message = m ? m[2]! : (subject ?? '');
    out.push({ oid, message, branch, date: isoOffset(date ?? ''), ...(message.startsWith(GITEDIT_STASH_TAG) ? { gitEdit: true } : {}) });
  }
  return out;
}

// --- blame ---------------------------------------------------------------------------------------------------------

/** Parses `git blame --porcelain`. Ranges follow the final file's line order. */
export function parseBlamePorcelain(stdout: Uint8Array | string, path?: RelPath): BlameRange[] {
  const lines = asText(stdout).split('\n');
  const meta = new Map<string, { name: string; email: string; time: number; tz: string; summary: string; filename: string }>();
  const out: BlameRange[] = [];
  let pending: { oid: string; start: number; count: number } | null = null;
  const flush = () => {
    if (!pending) return;
    const m = meta.get(pending.oid);
    const date = m ? isoFromEpoch(m.time, m.tz) : '';
    out.push({
      oid: pending.oid,
      startLine: pending.start,
      lineCount: pending.count,
      author: { name: m?.name ?? '', email: m?.email ?? '', date },
      summary: m?.summary ?? '',
      ...(m && path !== undefined && m.filename && m.filename !== path ? { origPath: nfc(m.filename) } : {}),
    });
    pending = null;
  };
  let current: string | null = null;
  for (const line of lines) {
    const h = /^([0-9a-f]{40,64}) (\d+) (\d+)(?: (\d+))?$/.exec(line);
    if (h) {
      current = h[1]!;
      if (h[4] !== undefined) {
        flush();
        pending = { oid: current, start: Number(h[3]), count: Number(h[4]) };
      }
      if (!meta.has(current)) meta.set(current, { name: '', email: '', time: 0, tz: '+0000', summary: '', filename: '' });
      continue;
    }
    if (line.startsWith('\t') || current === null) continue;
    const m = meta.get(current)!;
    const sp = line.indexOf(' ');
    const key = sp < 0 ? line : line.slice(0, sp);
    const value = sp < 0 ? '' : line.slice(sp + 1);
    if (key === 'author') m.name = value;
    else if (key === 'author-mail') m.email = value.replace(/^<|>$/g, '');
    else if (key === 'author-time') m.time = Number(value);
    else if (key === 'author-tz') m.tz = value;
    else if (key === 'summary') m.summary = value;
    else if (key === 'filename') m.filename = value;
  }
  flush();
  return out;
}

/**
 * A strict ISO 8601 date from git with its offset written out: git 2.56 prints UTC as `Z` (`%aI`, `iso-strict`) where
 * older versions print `+00:00`. Dates in the engine's results always end in `±hh:mm`, whatever git version made them.
 */
export function isoOffset(date: string): string {
  return date.endsWith('Z') ? `${date.slice(0, -1)}+00:00` : date;
}

function isoFromEpoch(seconds: number, tz: string): string {
  const tm = /^([+-])(\d\d)(\d\d)$/.exec(tz);
  const offsetMin = tm ? (tm[1] === '-' ? -1 : 1) * (Number(tm[2]) * 60 + Number(tm[3])) : 0;
  const d = new Date((seconds + offsetMin * 60) * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  const sign = offsetMin < 0 ? '-' : '+';
  const abs = Math.abs(offsetMin);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

// --- version -------------------------------------------------------------------------------------------------------

/** `git version 2.52.0.windows.1` -> `2.52.0`. `null` if unparseable. */
export function parseGitVersion(stdout: string): string | null {
  const m = /git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(stdout);
  return m ? `${m[1]}.${m[2]}.${m[3] ?? '0'}` : null;
}

/** Compares dotted versions numerically. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}
