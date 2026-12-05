import { GitEditError } from '@gitedit/platform';
import { mapOffset, normalizeEdits, type TextEdit } from './edits';

/**
 * The byte <-> text codec (IMPLEMENTATION 2.5 "Text codec and offsets"; FR-EDIT-02, FR-EDIT-16, NFR-10).
 *
 * `decode(bytes)` returns the **canonical text** (BOM stripped, every line break normalized to `\n`) plus a
 * {@link FileEncoding} that records how to restore the exact bytes. `encode(text, encoding)` restores them.
 *
 * Invariants (tested by property tests):
 * - `encode(decode(b).text, decode(b).encoding)` is byte-identical to `b` for every valid input.
 * - Canonical text never contains `\r`.
 * - Every offset in the app is a UTF-16 offset into canonical text (the convention of CodeMirror and micromark).
 * - Bytes outside an edit never change: after `mapEncoding(enc, edits)`, unedited line breaks keep their
 *   original style, and new line breaks get the dominant style.
 *
 * Supported charsets: UTF-8 (with or without BOM) and UTF-16 LE/BE with BOM. Anything else (invalid UTF-8,
 * binary content, UTF-32) throws `ENCODING_UNSUPPORTED`; the app then opens the file read-only or not at all.
 */

export type Eol = '\n' | '\r\n' | '\r';
export type Charset = 'utf-8' | 'utf-16le' | 'utf-16be';

/** A line break whose original style differs from {@link FileEncoding.eol}. */
export interface EolOverride {
  /** Offset of the `\n` in canonical text. */
  readonly offset: number;
  readonly eol: Eol;
}

export interface FileEncoding {
  readonly charset: Charset;
  readonly bom: boolean;
  /** Dominant line ending (most frequent; ties prefer `\n`, then `\r\n`). Files without breaks get `defaultEol`. */
  readonly eol: Eol;
  /** Sorted by offset; only breaks that differ from `eol`. Empty for files with consistent line endings. */
  readonly eolOverrides: readonly EolOverride[];
}

export interface DecodeOptions {
  /** Line ending for files that contain no line break yet. Default `'\n'`. */
  defaultEol?: Eol;
}

export interface Decoded {
  readonly text: string;
  readonly encoding: FileEncoding;
}

const UTF8_BOM = [0xef, 0xbb, 0xbf] as const;

/** The encoding of a new file (UTF-8, no BOM, LF). */
export const DEFAULT_ENCODING: FileEncoding = Object.freeze({ charset: 'utf-8', bom: false, eol: '\n', eolOverrides: Object.freeze([]) });

/** git's heuristic: a NUL byte in the first 8000 bytes means binary. */
export function looksBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 8000);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return true;
  return false;
}

/** A charset {@link sniffCharset} recognizes by its BOM but GitEdit does not read (`ENCODING_UNSUPPORTED`). */
export type UnsupportedCharset = 'utf-32le' | 'utf-32be';

/**
 * Detects charset and BOM without decoding. UTF-32's BOMs are told apart from UTF-16's (`ff fe 00 00` is UTF-32LE,
 * which git on Linux writes for `working-tree-encoding=UTF-32`; as UTF-16 its text has a NUL after every character).
 */
export function sniffCharset(bytes: Uint8Array): { charset: Charset | UnsupportedCharset; bom: boolean } {
  if (bytes.length >= 3 && bytes[0] === UTF8_BOM[0] && bytes[1] === UTF8_BOM[1] && bytes[2] === UTF8_BOM[2]) return { charset: 'utf-8', bom: true };
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0 && bytes[3] === 0) return { charset: 'utf-32le', bom: true };
  if (bytes.length >= 4 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0xfe && bytes[3] === 0xff) return { charset: 'utf-32be', bom: true };
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return { charset: 'utf-16le', bom: true };
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return { charset: 'utf-16be', bom: true };
  return { charset: 'utf-8', bom: false };
}

/** Decodes file bytes into canonical text. Throws `ENCODING_UNSUPPORTED` for invalid or binary content. */
export function decode(bytes: Uint8Array, options: DecodeOptions = {}): Decoded {
  const { charset, bom } = sniffCharset(bytes);
  if (charset === 'utf-32le' || charset === 'utf-32be')
    throw new GitEditError('ENCODING_UNSUPPORTED', 'The file is UTF-32 text.', { details: { reason: 'utf-32' } });
  let raw: string;
  if (charset === 'utf-8') {
    const body = bom ? bytes.subarray(3) : bytes;
    if (looksBinary(body)) throw new GitEditError('ENCODING_UNSUPPORTED', 'The file looks binary.', { details: { reason: 'binary' } });
    try {
      raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
    } catch (cause) {
      throw new GitEditError('ENCODING_UNSUPPORTED', 'The file is not valid UTF-8.', { details: { reason: 'invalid-utf8' }, cause });
    }
  } else {
    raw = decodeUtf16(bytes.subarray(2), charset === 'utf-16le');
  }
  return normalize(raw, charset, bom, options.defaultEol ?? '\n');
}

/** Like {@link decode} but returns `null` instead of throwing for unsupported content. */
export function tryDecode(bytes: Uint8Array, options?: DecodeOptions): Decoded | null {
  try {
    return decode(bytes, options);
  } catch {
    return null;
  }
}

/** Encodes canonical text with the file's original encoding. Throws `INVALID_ARGUMENT` if `text` contains `\r`. */
export function encode(text: string, encoding: FileEncoding): Uint8Array {
  if (text.includes('\r')) {
    throw new GitEditError('INVALID_ARGUMENT', 'Canonical text must not contain "\\r"; normalize it with normalizeLineBreaks() first.');
  }
  const withBreaks = restoreBreaks(text, encoding);
  if (encoding.charset === 'utf-8') {
    const body = new TextEncoder().encode(withBreaks);
    if (!encoding.bom) return body;
    const out = new Uint8Array(body.length + 3);
    out.set(UTF8_BOM, 0);
    out.set(body, 3);
    return out;
  }
  return encodeUtf16(withBreaks, encoding.charset === 'utf-16le', encoding.bom);
}

/** Canonicalizes arbitrary text (pastes, generated content): every `\r\n` and lone `\r` becomes `\n`. */
export function normalizeLineBreaks(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/**
 * Maps an encoding through edits made to its canonical text: overrides on deleted line breaks disappear, the
 * others move with the text. New line breaks (inside inserted text) use the dominant `eol`.
 */
export function mapEncoding(encoding: FileEncoding, edits: readonly TextEdit[]): FileEncoding {
  if (encoding.eolOverrides.length === 0 || edits.length === 0) return encoding;
  const sorted = normalizeEdits(edits);
  const overrides: EolOverride[] = [];
  for (const o of encoding.eolOverrides) {
    const deleted = sorted.some((e) => e.from <= o.offset && o.offset < e.to);
    if (deleted) continue;
    overrides.push({ offset: mapOffset(sorted, o.offset, 1), eol: o.eol });
  }
  return { ...encoding, eolOverrides: overrides };
}

/** Status-bar labels (StatusBar spec: "LF", "UTF-8"; BOM and mixed endings are shown explicitly). */
export function describeEncoding(encoding: FileEncoding): { eolLabel: 'LF' | 'CRLF' | 'CR' | 'Mixed'; encodingLabel: string } {
  const eolLabel = encoding.eolOverrides.length > 0 ? 'Mixed' : encoding.eol === '\r\n' ? 'CRLF' : encoding.eol === '\r' ? 'CR' : 'LF';
  const base = encoding.charset === 'utf-8' ? 'UTF-8' : encoding.charset === 'utf-16le' ? 'UTF-16 LE' : 'UTF-16 BE';
  return { eolLabel, encodingLabel: encoding.bom && encoding.charset === 'utf-8' ? `${base} BOM` : base };
}

/** Returns a copy of `encoding` with a different dominant EOL and no overrides (used by "Convert line endings"). */
export function withEol(encoding: FileEncoding, eol: Eol): FileEncoding {
  return { ...encoding, eol, eolOverrides: [] };
}

function normalize(raw: string, charset: Charset, bom: boolean, defaultEol: Eol): Decoded {
  // Pass 1: count styles.
  let lf = 0;
  let crlf = 0;
  let cr = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c === 13) {
      if (raw.charCodeAt(i + 1) === 10) {
        crlf++;
        i++;
      } else cr++;
    } else if (c === 10) lf++;
  }
  const total = lf + crlf + cr;
  let eol: Eol = defaultEol;
  if (total > 0) {
    eol = '\n';
    let best = lf;
    if (crlf > best) {
      eol = '\r\n';
      best = crlf;
    }
    if (cr > best) eol = '\r';
  }
  if (cr === 0 && crlf === 0) return { text: raw, encoding: { charset, bom, eol, eolOverrides: [] } };

  // Pass 2: build canonical text and record overrides.
  const parts: string[] = [];
  const overrides: EolOverride[] = [];
  let start = 0;
  let outLen = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    let kind: Eol | null = null;
    let width = 1;
    if (c === 13) {
      if (raw.charCodeAt(i + 1) === 10) {
        kind = '\r\n';
        width = 2;
      } else kind = '\r';
    } else if (c === 10) kind = '\n';
    if (kind === null) continue;
    const chunk = raw.slice(start, i);
    parts.push(chunk, '\n');
    outLen += chunk.length;
    if (kind !== eol) overrides.push({ offset: outLen, eol: kind });
    outLen += 1;
    i += width - 1;
    start = i + 1;
  }
  parts.push(raw.slice(start));
  return { text: parts.join(''), encoding: { charset, bom, eol, eolOverrides: overrides } };
}

function restoreBreaks(text: string, encoding: FileEncoding): string {
  const { eol, eolOverrides } = encoding;
  if (eol === '\n' && eolOverrides.length === 0) return text;
  if (eolOverrides.length === 0) return text.split('\n').join(eol);
  const parts: string[] = [];
  let start = 0;
  let k = 0;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) {
    while (k < eolOverrides.length && eolOverrides[k]!.offset < i) k++;
    const ov = k < eolOverrides.length && eolOverrides[k]!.offset === i ? eolOverrides[k]!.eol : eol;
    parts.push(text.slice(start, i), ov);
    start = i + 1;
  }
  parts.push(text.slice(start));
  return parts.join('');
}

function decodeUtf16(body: Uint8Array, littleEndian: boolean): string {
  if (body.length % 2 !== 0) throw new GitEditError('ENCODING_UNSUPPORTED', 'Truncated UTF-16 file.', { details: { reason: 'invalid-utf16' } });
  const units: number[] = Array.from({ length: body.length / 2 });
  for (let i = 0, j = 0; i < body.length; i += 2, j++) units[j] = littleEndian ? body[i]! | (body[i + 1]! << 8) : (body[i]! << 8) | body[i + 1]!;
  // Reject unpaired surrogates so the round trip stays exact.
  for (let i = 0; i < units.length; i++) {
    const u = units[i]!;
    if (u >= 0xd800 && u <= 0xdbff) {
      const next = units[i + 1];
      if (next === undefined || next < 0xdc00 || next > 0xdfff)
        throw new GitEditError('ENCODING_UNSUPPORTED', 'Invalid UTF-16 (unpaired surrogate).', { details: { reason: 'invalid-utf16' } });
      i++;
    } else if (u >= 0xdc00 && u <= 0xdfff) {
      throw new GitEditError('ENCODING_UNSUPPORTED', 'Invalid UTF-16 (unpaired surrogate).', { details: { reason: 'invalid-utf16' } });
    }
  }
  let s = '';
  const CHUNK = 8192;
  for (let i = 0; i < units.length; i += CHUNK) s += String.fromCharCode(...units.slice(i, i + CHUNK));
  return s;
}

function encodeUtf16(text: string, littleEndian: boolean, bom: boolean): Uint8Array {
  const offset = bom ? 2 : 0;
  const out = new Uint8Array(offset + text.length * 2);
  if (bom) {
    out[0] = littleEndian ? 0xff : 0xfe;
    out[1] = littleEndian ? 0xfe : 0xff;
  }
  for (let i = 0; i < text.length; i++) {
    const u = text.charCodeAt(i);
    const p = offset + i * 2;
    if (littleEndian) {
      out[p] = u & 0xff;
      out[p + 1] = u >> 8;
    } else {
      out[p] = u >> 8;
      out[p + 1] = u & 0xff;
    }
  }
  return out;
}
