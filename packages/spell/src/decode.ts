/**
 * Dictionary bytes -> text using the `.aff` `SET` (FR-CHECK-13, D-33). Hunspell dictionaries predate UTF-8 everywhere,
 * so they are decoded by their declared charset, not with `@gitedit/text` (UTF-8/UTF-16 only).
 */
import { GitEditError } from '@gitedit/platform';
import type { HunspellData } from './speller';

/** `SET` value (normalised) -> WHATWG encoding label; `latin1` is decoded by hand (TextDecoder maps it to cp1252). */
function encodingLabel(set: string): string | undefined {
  const s = set.trim().toLowerCase().replace(/_/g, '-');
  if (s === 'utf-8' || s === 'utf8') return 'utf-8';
  const iso = /^iso-?8859-?(\d{1,2})$/.exec(s);
  if (iso) {
    const n = Number(iso[1]);
    if (n === 1) return 'latin1';
    if (n >= 2 && n <= 15 && n !== 12) return `iso-8859-${n}`;
    return undefined;
  }
  if (s === 'koi8-r' || s === 'koi8-u') return s;
  if (s === 'microsoft-cp1251' || s === 'cp1251' || s === 'windows-1251') return 'windows-1251';
  return undefined;
}

function latin1(bytes: Uint8Array): string {
  let out = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) out += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return out;
}

function hasUtf8Bom(b: Uint8Array): boolean {
  return b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf;
}

/** The `SET` value of an `.aff` file, read without knowing the charset (directive names are ASCII). */
export function affCharset(aff: Uint8Array): string | undefined {
  const head = latin1(aff.subarray(0, Math.min(aff.length, 1 << 16)));
  const m = /^[ \t]*SET[ \t]+(\S+)/m.exec(head.charCodeAt(0) === 0xef ? head.slice(3) : head);
  return m?.[1];
}

function decodeWith(label: string, bytes: Uint8Array): string {
  if (label === 'latin1') return latin1(bytes);
  // TextDecoder strips a UTF-8 BOM itself.
  const text = new TextDecoder(label).decode(bytes);
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Decodes raw `.aff` / `.dic` bytes using the `.aff` `SET` (UTF-8, ISO8859-1..15, KOI8-R, KOI8-U, microsoft-cp1251).
 * A UTF-8 BOM wins over `SET`; without `SET` Hunspell's default ISO8859-1 applies. Strips a BOM. Throws
 * `GitEditError('ENCODING_UNSUPPORTED')` for other sets (ISCII-DEVANAGARI has no decoder in browsers or Node).
 */
export function decodeDictionary(aff: Uint8Array, dic: Uint8Array): HunspellData {
  const set = affCharset(aff);
  let label: string | undefined;
  if (hasUtf8Bom(aff)) label = 'utf-8';
  else if (set === undefined) label = 'latin1';
  else label = encodingLabel(set);
  if (label === undefined) {
    throw new GitEditError('ENCODING_UNSUPPORTED', `The dictionary uses the character set ${set}, which is not supported.`, { details: { set } });
  }
  const dicLabel = hasUtf8Bom(dic) ? 'utf-8' : label;
  return { aff: decodeWith(label, aff), dic: decodeWith(dicLabel, dic) };
}
