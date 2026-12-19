/**
 * A reader for the git index file, for what isomorphic-git's index walker does not expose (D-12):
 * - conflicted entries (stages 1 to 3): the walker returns one of the stages as if the file were staged, so the web
 *   engine lists unmerged files from here, as `git status` does (FR-GIT-14);
 * - file modes as recorded, which `webStage` keeps where the file system has no executable bit.
 * Index versions 2, 3 and 4 (path compression) are read; other versions are refused (`UNSUPPORTED`), as the web engine
 * treats them read-only (IMPLEMENTATION 3.7).
 */
import { GitEditError, type RelPath } from '@gitedit/platform';
import type { ConflictKind, Oid } from '../types';

export interface IndexEntry {
  readonly path: RelPath;
  /** 0 for a staged file; 1 (base), 2 (ours) and 3 (theirs) for a conflict. */
  readonly stage: 0 | 1 | 2 | 3;
  readonly oid: Oid;
  /** git file mode as an octal string (`100644`, `100755`, `120000`, `160000`). */
  readonly mode: string;
  /** Outside the sparse checkout (`skip-worktree`): git does not compare it with the worktree. */
  readonly skipWorktree: boolean;
  /** Added with `git add -N`: tracked, but nothing staged yet. */
  readonly intentToAdd: boolean;
  /** The file times, size and inode recorded with the entry (whole milliseconds), which say whether to hash the file. */
  readonly stat: IndexStat;
}

/** What an index entry records of its worktree file; all zero for one that was never checked out. */
export interface IndexStat {
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly size: number;
  readonly ino: number;
}

export interface IndexConflict {
  readonly path: RelPath;
  /** Blob ids by stage: 1 the merge base, 2 ours, 3 theirs. */
  readonly stages: { readonly 1?: Oid; readonly 2?: Oid; readonly 3?: Oid };
  readonly kind: ConflictKind;
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

/** The status letters git prints for a conflict (`UU`, `AA`, …) as a {@link ConflictKind}, from the stages present. */
export function conflictKindOfStages(s: { 1?: unknown; 2?: unknown; 3?: unknown }): ConflictKind {
  const b = s[1] !== undefined;
  const o = s[2] !== undefined;
  const t = s[3] !== undefined;
  if (b && o && t) return 'both-modified';
  if (!b && o && t) return 'both-added';
  if (b && !o && !t) return 'both-deleted';
  if (b && o) return 'deleted-by-them';
  if (b && t) return 'deleted-by-us';
  if (o) return 'added-by-us';
  return 'added-by-them';
}

/** Every entry of an index file, in index order. An empty or missing index (no bytes) has none. */
export function readIndexEntries(data: Uint8Array): IndexEntry[] {
  if (data.length === 0) return [];
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data.length < 12 || view.getUint32(0) !== 0x44495243 /* DIRC */) throw new GitEditError('UNSUPPORTED', 'The git index file is not readable.');
  const version = view.getUint32(4);
  if (version < 2 || version > 4) throw new GitEditError('UNSUPPORTED', `Git index version ${version} is not supported.`);
  const count = view.getUint32(8);
  const decoder = new TextDecoder();
  const out: IndexEntry[] = [];
  let off = 12;
  let prev: Uint8Array = new Uint8Array(0);
  for (let i = 0; i < count; i++) {
    const start = off;
    if (off + 62 > data.length) throw new GitEditError('UNSUPPORTED', 'The git index file is truncated.');
    const ms = (at: number) => view.getUint32(at) * 1000 + Math.floor(view.getUint32(at + 4) / 1e6);
    const stat: IndexStat = { ctimeMs: ms(off), mtimeMs: ms(off + 8), ino: view.getUint32(off + 20), size: view.getUint32(off + 36) };
    const mode = view.getUint32(off + 24);
    const oid = hex(data.subarray(off + 40, off + 60));
    const flags = view.getUint16(off + 60);
    off += 62;
    let extended = 0;
    if (flags & 0x4000) {
      if (version < 3 || off + 2 > data.length) throw new GitEditError('UNSUPPORTED', 'The git index file is not readable.');
      extended = view.getUint16(off);
      off += 2;
    }
    let name: Uint8Array;
    if (version === 4) {
      // Path compression: strip N bytes from the previous path, then a NUL-terminated suffix; no padding.
      let c = data[off++]!;
      let strip = c & 127;
      while (c & 128) {
        c = data[off++]!;
        strip = ((strip + 1) << 7) | (c & 127);
      }
      const end = data.indexOf(0, off);
      // A strip count past 4 bytes overflows: no path is that long, so the file is broken.
      if (end < 0 || strip < 0 || strip > prev.length) throw new GitEditError('UNSUPPORTED', 'The git index file is not readable.');
      const keep = prev.subarray(0, prev.length - strip);
      name = new Uint8Array(keep.length + (end - off));
      name.set(keep);
      name.set(data.subarray(off, end), keep.length);
      off = end + 1;
    } else {
      const end = data.indexOf(0, off);
      if (end < 0) throw new GitEditError('UNSUPPORTED', 'The git index file is not readable.');
      name = data.subarray(off, end);
      // Entries are padded with 1 to 8 NULs to a multiple of 8 bytes.
      off = start + ((off - start + name.length + 8) & ~7);
    }
    prev = name;
    out.push({
      path: decoder.decode(name) as RelPath,
      stage: ((flags >> 12) & 3) as 0 | 1 | 2 | 3,
      oid,
      mode: mode.toString(8).padStart(6, '0'),
      skipWorktree: (extended & 0x4000) !== 0,
      intentToAdd: (extended & 0x2000) !== 0,
      stat,
    });
  }
  return out;
}

/** Every path with entries in stages 1 to 3, in index order. */
export function readIndexConflicts(data: Uint8Array): IndexConflict[] {
  const byPath = new Map<string, { 1?: Oid; 2?: Oid; 3?: Oid }>();
  for (const e of readIndexEntries(data)) {
    if (e.stage === 0) continue;
    const s = byPath.get(e.path) ?? {};
    s[e.stage] = e.oid;
    byPath.set(e.path, s);
  }
  return [...byPath].map(([path, stages]) => ({ path: path as RelPath, stages, kind: conflictKindOfStages(stages) }));
}

/** An entry for {@link writeIndexFile}: a stage 0 entry with the file times isomorphic-git compares. */
export interface IndexEntryToWrite {
  readonly path: RelPath;
  readonly oid: Oid;
  /** git file mode as an octal string (`100644`, `100755`, `120000`, `160000`). */
  readonly mode: string;
  /** The worktree file's stat when it was written; `null` for an entry that is not checked out. */
  readonly stat: { readonly mtimeMs: number; readonly ctimeMs: number; readonly size: number; readonly ino: number } | null;
  readonly skipWorktree: boolean;
  /** Added with `git add -N` (kept when an index is written back). */
  readonly intentToAdd?: boolean;
  /** 0 (default) for a staged file; 1 to 3 for the sides of a conflict (kept when an index is written back). */
  readonly stage?: 0 | 1 | 2 | 3;
}

/**
 * A git index file (version 2, or 3 when an entry is outside the sparse checkout or intent-to-add) holding `entries`,
 * in git's order (path, then stage), with the checksum. File times are stored as isomorphic-git stores them (whole milliseconds), so
 * its worktree walk finds checked-out files unchanged without hashing them.
 */
export async function writeIndexFile(entries: readonly IndexEntryToWrite[]): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const sorted = entries
    .map((e) => ({ e, name: enc.encode(e.path) }))
    .sort((a, b) => {
      const n = Math.min(a.name.length, b.name.length);
      for (let i = 0; i < n; i++) if (a.name[i] !== b.name[i]) return a.name[i]! - b.name[i]!;
      return a.name.length - b.name.length || (a.e.stage ?? 0) - (b.e.stage ?? 0);
    });
  const extended = sorted.some(({ e }) => e.skipWorktree || e.intentToAdd);
  const parts: Uint8Array[] = [];
  const header = new Uint8Array(12);
  const hv = new DataView(header.buffer);
  header.set(enc.encode('DIRC'));
  hv.setUint32(4, extended ? 3 : 2);
  hv.setUint32(8, sorted.length);
  parts.push(header);
  const u32 = (n: number) => Math.floor(n) % 2 ** 32;
  for (const { e, name } of sorted) {
    const ext = e.skipWorktree || e.intentToAdd ? 2 : 0;
    const len = Math.ceil((62 + ext + name.length + 1) / 8) * 8;
    const b = new Uint8Array(len);
    const v = new DataView(b.buffer);
    const s = e.stat;
    const ctime = s ? s.ctimeMs : 0;
    const mtime = s ? s.mtimeMs : 0;
    v.setUint32(0, u32(ctime / 1000));
    v.setUint32(4, u32((ctime - Math.floor(ctime / 1000) * 1000) * 1e6));
    v.setUint32(8, u32(mtime / 1000));
    v.setUint32(12, u32((mtime - Math.floor(mtime / 1000) * 1000) * 1e6));
    // dev (16), uid (28), gid (32) stay 0, as the platform FileSystem reports them.
    v.setUint32(20, u32(s?.ino ?? 0));
    v.setUint32(24, parseInt(e.mode, 8));
    v.setUint32(36, u32(s?.size ?? 0));
    for (let i = 0; i < 20; i++) b[40 + i] = parseInt(e.oid.slice(i * 2, i * 2 + 2), 16);
    v.setUint16(60, (ext ? 0x4000 : 0) | ((e.stage ?? 0) << 12) | Math.min(name.length, 0xfff));
    if (ext) v.setUint16(62, (e.skipWorktree ? 0x4000 : 0) | (e.intentToAdd ? 0x2000 : 0));
    b.set(name, 62 + ext);
    parts.push(b);
  }
  const body = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    body.set(p, o);
    o += p.length;
  }
  const sum = new Uint8Array(await crypto.subtle.digest('SHA-1', body));
  const out = new Uint8Array(body.length + 20);
  out.set(body);
  out.set(sum, body.length);
  return out;
}

/**
 * An index file of version 4 (path compression, which git writes with `feature.manyFiles` or `index.version=4`)
 * rewritten as version 3, which isomorphic-git reads: the same entries with their file times, modes and flags, the
 * paths spelled out and padded, extensions dropped (isomorphic-git reads none of them), a new checksum. `null` for
 * any other version (read it as it is). Only for reading: the local folder mode hands it to isomorphic-git in place of
 * the file and never writes it back (packages/git/web-git-parity.md, "Local folder mode").
 */
export async function indexV4AsV3(data: Uint8Array): Promise<Uint8Array | null> {
  if (data.length < 12) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (view.getUint32(0) !== 0x44495243 /* DIRC */ || view.getUint32(4) !== 4) return null;
  const count = view.getUint32(8);
  const parts: Uint8Array[] = [];
  const header = new Uint8Array(12);
  header.set(data.subarray(0, 12));
  new DataView(header.buffer).setUint32(4, 3);
  parts.push(header);
  const end = data.length - 20;
  let off = 12;
  let prev: Uint8Array = new Uint8Array(0);
  for (let i = 0; i < count; i++) {
    if (off + 62 > end) throw new GitEditError('UNSUPPORTED', 'The git index file is truncated.');
    const flags = view.getUint16(off + 60);
    const fixed = flags & 0x4000 ? 64 : 62;
    if (off + fixed > end) throw new GitEditError('UNSUPPORTED', 'The git index file is truncated.');
    const stats = data.subarray(off, off + fixed);
    off += fixed;
    let c = data[off++]!;
    let strip = c & 127;
    while (c & 128) {
      c = data[off++]!;
      strip = ((strip + 1) << 7) | (c & 127);
    }
    const nul = data.indexOf(0, off);
    if (nul < 0 || nul >= end || strip < 0 || strip > prev.length) throw new GitEditError('UNSUPPORTED', 'The git index file is not readable.');
    const keep = prev.subarray(0, prev.length - strip);
    const name = new Uint8Array(keep.length + (nul - off));
    name.set(keep);
    name.set(data.subarray(off, nul), keep.length);
    off = nul + 1;
    prev = name;
    // Versions 2 and 3: the entry padded with 1 to 8 NULs to a multiple of 8 bytes.
    const entry = new Uint8Array((fixed + name.length + 8) & ~7);
    entry.set(stats);
    entry.set(name, fixed);
    parts.push(entry);
  }
  const body = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    body.set(p, o);
    o += p.length;
  }
  const sum = new Uint8Array(await crypto.subtle.digest('SHA-1', body));
  const out = new Uint8Array(body.length + 20);
  out.set(body);
  out.set(sum, body.length);
  return out;
}

/** What {@link indexFileInfo} reads of an index file without reading its entries' paths. */
export interface IndexFileInfo {
  readonly version: number;
  /** The extensions the file carries (`link`: split index, `sdir`: sparse index). */
  readonly extensions: readonly string[];
  /** An entry is marked skip-worktree (`git update-index --skip-worktree`, or outside a sparse checkout). */
  readonly skipWorktree: boolean;
  /** An entry is marked assume-unchanged (`git update-index --assume-unchanged`: git's "assume valid" bit). */
  readonly assumeUnchanged: boolean;
}

/**
 * The version of an index file, the extensions it carries and whether an entry is marked skip-worktree or
 * assume-unchanged, or `null` for what is no index file.
 */
export function indexFileInfo(data: Uint8Array): IndexFileInfo | null {
  if (data.length < 32) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (view.getUint32(0) !== 0x44495243) return null;
  const version = view.getUint32(4);
  const extensions: string[] = [];
  let skipWorktree = false;
  let assumeUnchanged = false;
  const info = (): IndexFileInfo => ({ version, extensions, skipWorktree, assumeUnchanged });
  if (version < 2 || version > 4) return info();
  // Skip the entries (as readIndexEntries reads them), then read the extension headers up to the checksum.
  const count = view.getUint32(8);
  const end = data.length - 20;
  let off = 12;
  // A truncated or broken file: the version, without extensions (reading it fails later with its own error).
  for (let i = 0; i < count; i++) {
    const start = off;
    if (off + 62 > end) return info();
    const flags = view.getUint16(off + 60);
    // The first flags word, in every version: "assume valid" is 0x8000 (P4 of the review of the follow-up commits).
    if (flags & 0x8000) assumeUnchanged = true;
    // The extended flags (version 3 and later): skip-worktree is 0x4000 of the second word.
    if (flags & 0x4000 && off + 64 <= end && view.getUint16(off + 62) & 0x4000) skipWorktree = true;
    off += flags & 0x4000 ? 64 : 62;
    if (off >= end) return info();
    if (version === 4) {
      while (off < end && data[off++]! & 128);
      const nul = data.indexOf(0, off);
      if (nul < 0 || nul >= end) return info();
      off = nul + 1;
    } else {
      const nul = data.indexOf(0, off);
      if (nul < 0 || nul >= end) return info();
      off = start + ((nul - start + 8) & ~7);
    }
  }
  const dec = new TextDecoder();
  while (off + 8 <= end) {
    const sig = dec.decode(data.subarray(off, off + 4));
    const size = view.getUint32(off + 4);
    extensions.push(sig);
    off += 8 + size;
  }
  return info();
}
