import { GitEditError } from '@gitedit/platform';

/**
 * A small XML reader and printer for draw.io's `mxfile` documents (IMPLEMENTATION 3.9 "Deterministic output"). It
 * runs in workers and Node, where there is no `DOMParser`, and records source offsets so the normalizer can splice
 * unchanged pages back verbatim. Supported: elements, attributes, text, CDATA, comments, processing instructions and a
 * DOCTYPE (the last three are skipped). Not supported: entity declarations beyond the five XML entities and character
 * references (draw.io never writes them).
 */
export interface XmlElement {
  readonly kind: 'element';
  readonly name: string;
  /** Attributes in source order, values decoded. */
  readonly attrs: readonly (readonly [string, string])[];
  readonly children: readonly XmlNode[];
  /** Offsets of the element in the parsed source (`<` to after `>`). */
  readonly start: number;
  readonly end: number;
}

export interface XmlText {
  readonly kind: 'text';
  /** Decoded text. */
  readonly text: string;
}

export type XmlNode = XmlElement | XmlText;

export interface XmlDocument {
  /** Everything before the root element (XML declaration, DOCTYPE, comments, whitespace), verbatim. */
  readonly prolog: string;
  readonly root: XmlElement;
}

const NAME = /[A-Za-z_:][\w:.-]*/y;

/** Parses `src`; throws `PARSE_ERROR` for anything that is not well-formed enough to be a draw.io file. */
export function parseXml(src: string): XmlDocument {
  let i = 0;
  const fail = (what: string): never => {
    throw new GitEditError('PARSE_ERROR', `The diagram XML is not valid (${what} at offset ${i}).`, { details: { offset: i } });
  };
  const skipMisc = (): void => {
    for (;;) {
      while (i < src.length && /\s/.test(src[i]!)) i++;
      if (src.startsWith('<?', i)) {
        const e = src.indexOf('?>', i + 2);
        if (e < 0) fail('unterminated processing instruction');
        i = e + 2;
      } else if (src.startsWith('<!--', i)) {
        const e = src.indexOf('-->', i + 4);
        if (e < 0) fail('unterminated comment');
        i = e + 3;
      } else if (src.startsWith('<!DOCTYPE', i) || src.startsWith('<!doctype', i)) {
        let depth = 0;
        for (i += 9; i < src.length; i++) {
          const c = src[i];
          if (c === '[') depth++;
          else if (c === ']') depth--;
          else if (c === '>' && depth <= 0) break;
        }
        if (i >= src.length) fail('unterminated DOCTYPE');
        i++;
      } else return;
    }
  };

  const parseElement = (): XmlElement => {
    const start = i;
    i++; // <
    NAME.lastIndex = i;
    const m = NAME.exec(src);
    if (!m) return fail('element name expected');
    const name = m[0];
    i = NAME.lastIndex;
    const attrs: (readonly [string, string])[] = [];
    // Attributes (`name="value"` or `name='value'`, whitespace around `=`), scanned by hand: linear on any input.
    for (;;) {
      let j = i;
      while (j < src.length && /\s/.test(src[j]!)) j++;
      NAME.lastIndex = j;
      const a = NAME.exec(src);
      if (!a) break;
      j = NAME.lastIndex;
      while (j < src.length && /\s/.test(src[j]!)) j++;
      if (src[j] !== '=') break;
      j++;
      while (j < src.length && /\s/.test(src[j]!)) j++;
      const quote = src[j];
      if (quote !== '"' && quote !== "'") break;
      const end = src.indexOf(quote, j + 1);
      if (end < 0) break;
      attrs.push([a[0], decodeEntities(src.slice(j + 1, end))]);
      i = end + 1;
    }
    while (i < src.length && /\s/.test(src[i]!)) i++;
    if (src.startsWith('/>', i)) {
      i += 2;
      return { kind: 'element', name, attrs, children: [], start, end: i };
    }
    if (src[i] !== '>') fail(`">" expected in <${name}>`);
    i++;
    const children: XmlNode[] = [];
    for (;;) {
      if (i >= src.length) fail(`</${name}> expected`);
      if (src.startsWith('</', i)) {
        i += 2;
        NAME.lastIndex = i;
        const c = NAME.exec(src);
        if (!c || c[0] !== name) fail(`</${name}> expected`);
        i = NAME.lastIndex;
        while (i < src.length && /\s/.test(src[i]!)) i++;
        if (src[i] !== '>') fail(`">" expected in </${name}>`);
        i++;
        return { kind: 'element', name, attrs, children, start, end: i };
      }
      if (src.startsWith('<!--', i)) {
        const e = src.indexOf('-->', i + 4);
        if (e < 0) fail('unterminated comment');
        i = e + 3;
      } else if (src.startsWith('<![CDATA[', i)) {
        const e = src.indexOf(']]>', i + 9);
        if (e < 0) fail('unterminated CDATA');
        children.push({ kind: 'text', text: src.slice(i + 9, e) });
        i = e + 3;
      } else if (src.startsWith('<?', i)) {
        const e = src.indexOf('?>', i + 2);
        if (e < 0) fail('unterminated processing instruction');
        i = e + 2;
      } else if (src[i] === '<') {
        children.push(parseElement());
      } else {
        const e = src.indexOf('<', i);
        const end = e < 0 ? src.length : e;
        children.push({ kind: 'text', text: decodeEntities(src.slice(i, end)) });
        i = end;
      }
    }
  };

  skipMisc();
  const prologEnd = i;
  if (src[i] !== '<') fail('root element expected');
  const root = parseElement();
  skipMisc();
  if (i < src.length && src.slice(i).trim() !== '') fail('content after the root element');
  return { prolog: src.slice(0, prologEnd), root };
}

const NAMED: Readonly<Record<string, string>> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** Decodes the five XML entities and numeric character references; anything else stays as written. */
export function decodeEntities(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return NAMED[e] ?? m;
  });
}

/** Escapes an attribute value the way draw.io writes it (`&#10;` for newlines, so values stay on one line). */
export function escapeAttr(s: string): string {
  return s.replace(/[&<>"\n\r\t]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\n': '&#10;', '\r': '&#13;', '\t': '&#9;' })[c]!);
}

export function escapeText(s: string): string {
  return s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);
}

export function attr(el: XmlElement, name: string): string | null {
  for (const [k, v] of el.attrs) if (k === name) return v;
  return null;
}

export function childElements(el: XmlElement, name?: string): XmlElement[] {
  const out: XmlElement[] = [];
  for (const c of el.children) if (c.kind === 'element' && (name === undefined || c.name === name)) out.push(c);
  return out;
}

/** Text content of an element (its direct text children, concatenated). */
export function textOf(el: XmlElement): string {
  let s = '';
  for (const c of el.children) if (c.kind === 'text') s += c.text;
  return s;
}

/** Writes an element on one line (attributes in the given order). */
export function serializeXml(el: XmlElement): string {
  const open = `<${el.name}${el.attrs.map(([k, v]) => ` ${k}="${escapeAttr(v)}"`).join('')}`;
  if (el.children.length === 0) return `${open} />`;
  return `${open}>${el.children.map((c) => (c.kind === 'text' ? escapeText(c.text) : serializeXml(c))).join('')}</${el.name}>`;
}

/**
 * Pretty prints an element the way draw.io desktop writes `.drawio` files: two-space indentation, one element per
 * line, `" />"` for empty elements, elements with text keep it inline. `verbatim` returns source text to splice in
 * for an element instead of printing it (unchanged pages, IMPLEMENTATION 3.9 rule 3).
 */
export function prettyXml(el: XmlElement, o: { indent?: string; verbatim?: (el: XmlElement) => string | null } = {}): string {
  const out: string[] = [];
  const write = (e: XmlElement, depth: number) => {
    const pad = (o.indent ?? '  ').repeat(depth);
    const raw = o.verbatim?.(e);
    if (raw !== null && raw !== undefined) {
      out.push(pad + raw);
      return;
    }
    const open = `<${e.name}${e.attrs.map(([k, v]) => ` ${k}="${escapeAttr(v)}"`).join('')}`;
    const elements = e.children.filter((c): c is XmlElement => c.kind === 'element');
    const text = e.children.some((c) => c.kind === 'text' && c.text.trim() !== '');
    if (e.children.length === 0 || (!text && elements.length === 0)) out.push(`${pad}${open} />`);
    else if (text) out.push(pad + serializeXml(e));
    else {
      out.push(`${pad}${open}>`);
      for (const c of elements) write(c, depth + 1);
      out.push(`${pad}</${e.name}>`);
    }
  };
  write(el, 0);
  return out.join('\n');
}
