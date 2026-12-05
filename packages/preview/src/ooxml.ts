import { unzipSync } from 'fflate';
import { GitEditError } from '@gitedit/platform';
import { PREVIEW_LIMITS } from './types';

/**
 * Office Open XML packages (Excel, PowerPoint; Word goes through mammoth): a zip file of XML parts. Parts are read with
 * `fflate` and scanned with small regular expressions instead of a DOM: the parts these previews need (cells, shared
 * strings, slide text) never nest the elements that are matched, and scanning keeps large sheets fast and light.
 * Element names match with any namespace prefix (`row`, `x:row`).
 */

export type Package = ReadonlyMap<string, Uint8Array>;

/**
 * Unpacks the parts of `bytes` that `want` accepts. Refuses files over `officeBytes` and packages whose wanted parts
 * add up to more than `officeUnpackedBytes` unpacked (zip bombs): `TOO_LARGE`. A file that is not a zip: `PARSE_ERROR`.
 */
export function openPackage(bytes: Uint8Array, want: (name: string) => boolean): Package {
  if (bytes.byteLength > PREVIEW_LIMITS.officeBytes) throw new GitEditError('TOO_LARGE', 'This file is too large to preview.');
  let unpacked = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, {
      filter(f) {
        if (!want(f.name)) return false;
        unpacked += f.originalSize;
        if (unpacked > PREVIEW_LIMITS.officeUnpackedBytes) throw new GitEditError('TOO_LARGE', 'This file is too large to preview.');
        return true;
      },
    });
  } catch (err) {
    if (err instanceof GitEditError) throw err;
    throw new GitEditError('PARSE_ERROR', 'This file could not be read: it is damaged or not in the format its name says.', { cause: err });
  }
  return new Map(Object.entries(files));
}

const decoder = new TextDecoder('utf-8');

/** A part as text (`null` when it is missing). */
export function partText(pkg: Package, name: string): string | null {
  const bytes = pkg.get(name);
  return bytes ? decoder.decode(bytes) : null;
}

const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** XML character data: the five named entities and numeric references (`&#10;`, `&#x41;`). */
export function decodeXml(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return ENTITIES[e] ?? m;
  });
}

/** An attribute of a start tag's text (`r="B2"` in `<c r="B2" t="s">`), decoded; prefixed names match too (`r:id`). */
export function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\s${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
  return m ? decodeXml(m[1] ?? m[2] ?? '') : null;
}

export interface XmlElement {
  /** The attributes part of the start tag (` r="B2" t="s"`). */
  readonly attrs: string;
  /** The element's content (`''` for empty elements). */
  readonly inner: string;
}

const elementRes = new Map<string, RegExp>();

/**
 * Every `localName` element of `xml` in document order (any prefix). Only for elements that do not contain an element
 * of the same name.
 */
export function* elements(xml: string, localName: string): Generator<XmlElement> {
  let re = elementRes.get(localName);
  if (!re) {
    re = new RegExp(`<(?:[A-Za-z_][\\w.-]*:)?${localName}(?=[\\s/>])([^>]*?)(?:/>|>([\\s\\S]*?)</(?:[A-Za-z_][\\w.-]*:)?${localName}\\s*>)`, 'g');
    elementRes.set(localName, re);
  }
  re.lastIndex = 0;
  for (let m = re.exec(xml); m !== null; m = re.exec(xml)) yield { attrs: m[1] ?? '', inner: m[2] ?? '' };
}

/** The first `localName` element, or `null`. */
export function firstElement(xml: string, localName: string): XmlElement | null {
  for (const e of elements(xml, localName)) return e;
  return null;
}

/** The text of every `<t>` (any prefix) inside `xml`, joined: the text of a shared string, an inline string or a run. */
export function textOf(xml: string, localName = 't'): string {
  let out = '';
  for (const e of elements(xml, localName)) out += decodeXml(e.inner);
  return out;
}

/** `Relationship`s of a `.rels` part: id → target, resolved against the folder of the part they belong to. */
export function relationships(pkg: Package, partName: string): Map<string, { readonly target: string; readonly type: string }> {
  const slash = partName.lastIndexOf('/');
  const dir = slash >= 0 ? partName.slice(0, slash) : '';
  const rels = partText(pkg, `${dir ? `${dir}/` : ''}_rels/${partName.slice(slash + 1)}.rels`);
  const out = new Map<string, { target: string; type: string }>();
  if (!rels) return out;
  for (const r of elements(rels, 'Relationship')) {
    const id = attr(r.attrs, 'Id');
    const target = attr(r.attrs, 'Target');
    if (!id || !target || attr(r.attrs, 'TargetMode') === 'External') continue;
    out.set(id, { target: resolvePart(dir, target), type: attr(r.attrs, 'Type') ?? '' });
  }
  return out;
}

/** A relationship target relative to `dir` (`../slides/slide1.xml`, `/xl/worksheets/sheet1.xml`) as a part name. */
export function resolvePart(dir: string, target: string): string {
  const parts = target.startsWith('/') ? [] : dir.split('/').filter(Boolean);
  for (const seg of target.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

/** The main part of an Office package (`xl/workbook.xml`, `ppt/presentation.xml`) from the package relationships. */
export function officeDocumentPath(pkg: Package): string | null {
  const rels = partText(pkg, '_rels/.rels');
  if (!rels) return null;
  for (const r of elements(rels, 'Relationship')) {
    if ((attr(r.attrs, 'Type') ?? '').endsWith('/officeDocument')) {
      const target = attr(r.attrs, 'Target');
      if (target) return resolvePart('', target);
    }
  }
  return null;
}

/**
 * Refuses packages that unpack to more than `officeUnpackedBytes` (zip bombs) before mammoth inflates anything: only
 * the zip's directory is read.
 */
export function checkPackageSize(bytes: Uint8Array): void {
  if (bytes.byteLength > PREVIEW_LIMITS.officeBytes) throw new GitEditError('TOO_LARGE', 'This file is too large to preview.');
  let total = 0;
  try {
    unzipSync(bytes, {
      filter(f) {
        total += f.originalSize;
        if (total > PREVIEW_LIMITS.officeUnpackedBytes) throw new GitEditError('TOO_LARGE', 'This file is too large to preview.');
        return false;
      },
    });
  } catch (err) {
    if (err instanceof GitEditError) throw err;
    throw new GitEditError('PARSE_ERROR', 'This file could not be read: it is damaged or not in the format its name says.', { cause: err });
  }
}
