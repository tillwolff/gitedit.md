/**
 * A streaming tar reader for the AI runtime downloads (D-42, `ai-runtime-install.ts`): npm tarballs are ustar archives
 * that may carry pax headers (`x`, for long paths) and, from older packers, GNU long names (`L`, `K`). The reader only
 * parses; deciding what to write, and refusing paths that could leave the target folder, is the caller's job.
 *
 * It has no imports on purpose: `scripts/ai-runtimes.mjs` loads it with Node's type stripping to check the real
 * vendor tarballs, so it must stay erasable TypeScript (no enums, namespaces or parameter properties).
 */

/** One archive entry, with GNU long names and the pax `path`, `linkpath` and `size` records applied. */
export interface TarEntry {
  /** The path as written in the archive (POSIX separators, not normalized, not validated). */
  readonly path: string;
  /** `file` for regular files (`0`, NUL, contiguous `7`); `other` for devices, FIFOs, sparse files and unknown types. */
  readonly type: 'file' | 'directory' | 'symlink' | 'hardlink' | 'other';
  /** Permission bits (`0o7777`). */
  readonly mode: number;
  readonly size: number;
  /** Target of a symlink or hardlink, else `''`. */
  readonly linkPath: string;
}

/** A damaged or truncated archive. */
export class TarError extends Error {
  override readonly name = 'TarError';
}

/**
 * Reads `source` (the decompressed tar bytes) entry by entry. `onEntry` gets each entry and its body; it may read the
 * body (once, before it resolves) or ignore it, the rest is skipped. Pulling the next bytes only when `onEntry` asks
 * for them keeps the source's backpressure: a slow disk slows the decompression, nothing piles up in memory.
 * Rejects with {@link TarError} on a bad header checksum or a truncated archive, or with what `onEntry` throws.
 */
export async function readTar(
  source: AsyncIterable<Uint8Array>,
  onEntry: (entry: TarEntry, body: AsyncIterable<Uint8Array>) => Promise<void> | void,
): Promise<void> {
  const input = source[Symbol.asyncIterator]();
  let chunk: Uint8Array = EMPTY;
  let at = 0;
  let ended = false;

  /** The next bytes, at most `max` (a view into the source chunk), or `null` at the end of the source. */
  const next = async (max: number): Promise<Uint8Array | null> => {
    while (at >= chunk.length) {
      if (ended) return null;
      const r = await input.next();
      if (r.done) {
        ended = true;
        return null;
      }
      chunk = r.value;
      at = 0;
    }
    const n = Math.min(max, chunk.length - at);
    const out = chunk.subarray(at, at + n);
    at += n;
    return out;
  };
  /** Exactly `n` bytes, or `null` when the source ended before the first of them. */
  const exactly = async (n: number): Promise<Uint8Array | null> => {
    if (n === 0) return EMPTY;
    const first = await next(n);
    if (!first) return null;
    if (first.length === n) return first;
    const out = new Uint8Array(n);
    out.set(first);
    for (let got = first.length; got < n;) {
      const part = await next(n - got);
      if (!part) throw truncated();
      out.set(part, got);
      got += part.length;
    }
    return out;
  };
  const skip = async (n: number): Promise<void> => {
    for (let left = n; left > 0;) {
      const part = await next(left);
      if (!part) throw truncated();
      left -= part.length;
    }
  };
  /** A metadata body (long name, pax records): bounded, so a damaged size can not exhaust memory. */
  const meta = async (size: number): Promise<Uint8Array> => {
    if (size > MAX_META) throw new TarError(`A tar metadata record of ${size} bytes is too large.`);
    const bytes = await exactly(size);
    if (!bytes) throw truncated();
    await skip(padding(size));
    return bytes;
  };

  let longName: string | null = null;
  let longLink: string | null = null;
  let pax = new Map<string, string>();
  try {
    for (;;) {
      const header = await exactly(BLOCK);
      // The end: two zero blocks (one is enough to stop), or a source that simply ends between entries.
      if (!header || header.every((b) => b === 0)) return;
      verifyChecksum(header);
      const flag = String.fromCharCode(header[156] ?? 0);
      let size = parseNumber(header, 124, 12);

      if (flag === 'L' || flag === 'K') {
        const name = cString(await meta(size), 0, size);
        if (flag === 'L') longName = name;
        else longLink = name;
        continue;
      }
      if (flag === 'x') {
        for (const [k, v] of parsePax(await meta(size))) pax.set(k, v);
        continue;
      }
      if (flag === 'g') {
        // Global pax records describe the whole archive (comments, a creation tool); none of them matter here.
        await meta(size);
        continue;
      }

      const paxSize = pax.get('size');
      if (paxSize !== undefined) {
        const n = Number(paxSize);
        if (!Number.isSafeInteger(n) || n < 0) throw new TarError(`A tar entry has an invalid size (${paxSize}).`);
        size = n;
      }
      const ustar = header[257] === 0x75 && cString(header, 257, 6) === 'ustar' && header[262] === 0;
      const prefix = ustar ? cString(header, 345, 155) : '';
      const name = cString(header, 0, 100);
      const entry: TarEntry = {
        path: pax.get('path') ?? longName ?? (prefix ? `${prefix}/${name}` : name),
        type: entryType(flag),
        mode: parseNumber(header, 100, 8) & 0o7777,
        size,
        linkPath: pax.get('linkpath') ?? longLink ?? cString(header, 157, 100),
      };
      longName = null;
      longLink = null;
      pax = new Map();

      // Directories and links have no body, whatever their size field says (GNU dumpdirs aside, which npm never writes).
      let left = entry.type === 'file' || entry.type === 'other' ? size : 0;
      let open = true;
      const body: AsyncIterable<Uint8Array> = {
        async *[Symbol.asyncIterator]() {
          if (!open) throw new TarError('A tar entry body was read after its turn.');
          while (left > 0) {
            const part = await next(Math.min(left, MAX_PART));
            if (!part) throw truncated();
            left -= part.length;
            yield part;
          }
        },
      };
      try {
        await onEntry(entry, body);
      } finally {
        open = false;
      }
      await skip(left + padding(entry.type === 'file' || entry.type === 'other' ? size : 0));
    }
  } finally {
    // Stop the source when the archive ends early or the caller failed (closes the file and the decompressor).
    if (!ended) await input.return?.().catch(() => {});
  }
}

/**
 * The segments of an archive path, or `null` when the path could leave the folder it is extracted into: absolute
 * paths, drive letters, `..` segments, backslashes (separators on Windows) and colons (NTFS alternate data streams).
 * Empty and `.` segments are dropped (`a//./b` is `a/b`).
 */
export function entrySegments(path: string): string[] | null {
  if (path.startsWith('/') || path.includes('\\') || path.includes('\0') || /^[A-Za-z]:/.test(path)) return null;
  const segments = path.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.some((s) => s === '..' || s.includes(':'))) return null;
  return segments;
}

/**
 * A test for paths (POSIX, relative, no leading `./`) against glob patterns: `*` and `?` stay within a folder name,
 * `**` crosses folders, and a pattern ending in `/**` also matches the folder itself.
 */
export function pathMatcher(patterns: readonly string[]): (path: string, directory: boolean) => boolean {
  const res = patterns.map(globToRegExp);
  return (path, directory) => res.some((re) => re.test(path) || (directory && re.test(`${path}/`)));
}

// ---------------------------------------------------------------------------------------------------- helpers

function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      // `**/` is any number of folders (none too), any other `**` anything.
      if (glob[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

const BLOCK = 512;
const EMPTY = new Uint8Array(0);
/** Long names and pax records are short; anything larger is a damaged archive. */
const MAX_META = 1024 * 1024;
/** The largest body piece handed to `onEntry` at once. */
const MAX_PART = 1024 * 1024;
const utf8 = new TextDecoder('utf-8');

function truncated(): TarError {
  return new TarError('The tar archive ends in the middle of an entry.');
}

function padding(size: number): number {
  return (BLOCK - (size % BLOCK)) % BLOCK;
}

function entryType(flag: string): TarEntry['type'] {
  if (flag === '0' || flag === '\0' || flag === '7') return 'file';
  if (flag === '5') return 'directory';
  if (flag === '2') return 'symlink';
  if (flag === '1') return 'hardlink';
  return 'other';
}

/** A NUL-terminated string field (UTF-8; npm writes UTF-8 names). */
function cString(bytes: Uint8Array, offset: number, length: number): string {
  const end = Math.min(bytes.length, offset + length);
  let stop = offset;
  while (stop < end && bytes[stop] !== 0) stop++;
  return utf8.decode(bytes.subarray(offset, stop));
}

/** A numeric field: octal text, or GNU's base-256 (high bit set) for sizes beyond 8 GiB. */
function parseNumber(bytes: Uint8Array, offset: number, length: number): number {
  const first = bytes[offset] ?? 0;
  if (first & 0x80) {
    if (first === 0xff) throw new TarError('A tar header holds a negative number.');
    let n = first & 0x7f;
    for (let i = offset + 1; i < offset + length; i++) n = n * 256 + (bytes[i] ?? 0);
    if (!Number.isSafeInteger(n)) throw new TarError('A tar header holds a number that is too large.');
    return n;
  }
  const text = cString(bytes, offset, length).trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) throw new TarError(`A tar header holds an invalid number (${JSON.stringify(text)}).`);
  return parseInt(text, 8);
}

/** The header checksum: the byte sum with the checksum field read as spaces (unsigned, or signed by old packers). */
function verifyChecksum(header: Uint8Array): void {
  const stored = parseNumber(header, 148, 8);
  let unsigned = 0;
  let signed = 0;
  for (let i = 0; i < BLOCK; i++) {
    const b = i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0);
    unsigned += b;
    signed += b > 127 ? b - 256 : b;
  }
  if (stored !== unsigned && stored !== signed) throw new TarError('The tar archive is damaged (a header checksum does not match).');
}

/** pax records: `<length> <key>=<value>\n`, the length in bytes and counting the whole record. */
function parsePax(bytes: Uint8Array): Map<string, string> {
  const out = new Map<string, string>();
  let at = 0;
  while (at < bytes.length && bytes[at] !== 0) {
    let space = at;
    while (space < bytes.length && bytes[space] !== 0x20) space++;
    const length = Number(utf8.decode(bytes.subarray(at, space)));
    if (!Number.isSafeInteger(length) || length <= space - at + 1 || at + length > bytes.length || bytes[at + length - 1] !== 0x0a)
      throw new TarError('The tar archive holds a damaged pax header.');
    const record = utf8.decode(bytes.subarray(space + 1, at + length - 1));
    const eq = record.indexOf('=');
    if (eq > 0) out.set(record.slice(0, eq), record.slice(eq + 1));
    at += length;
  }
  return out;
}
