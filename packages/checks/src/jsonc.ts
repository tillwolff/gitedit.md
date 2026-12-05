/**
 * A small JSON parser that keeps source positions (for `.gitedit/checks.json` diagnostics with JSON pointers and
 * byte-minimal writes). Accepts `//` and `/* *\/` comments and trailing commas (reported as `lenient`), never
 * evaluates anything (FR-CHECK-19: repository content is data only).
 */

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export interface JsonMember {
  readonly key: string;
  readonly keyFrom: number;
  readonly keyTo: number;
  readonly value: JsonNode;
}

export interface JsonNode {
  readonly type: 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';
  readonly from: number;
  readonly to: number;
  readonly value: JsonValue;
  /** Objects: members in source order (duplicates kept; the last one wins in `value`). */
  readonly members?: readonly JsonMember[];
  readonly items?: readonly JsonNode[];
}

export interface JsonParseResult {
  readonly root: JsonNode | null;
  /** First syntax error (the parser stops there). */
  readonly error: { readonly message: string; readonly offset: number } | null;
  /** Non-standard syntax that was accepted: comments, trailing commas. */
  readonly lenient: readonly { readonly message: string; readonly offset: number }[];
}

class ParseError extends Error {
  constructor(
    message: string,
    readonly offset: number,
  ) {
    super(message);
  }
}

export function parseJsonc(text: string): JsonParseResult {
  let i = 0;
  const lenient: { message: string; offset: number }[] = [];
  const fail = (message: string, at = i): never => {
    throw new ParseError(message, at);
  };
  const ws = (): void => {
    for (;;) {
      const c = text[i];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '﻿') {
        i++;
        continue;
      }
      if (c === '/' && text[i + 1] === '/') {
        if (!lenient.some((l) => l.message.startsWith('Comments'))) lenient.push({ message: 'Comments are not standard JSON.', offset: i });
        const nl = text.indexOf('\n', i);
        i = nl < 0 ? text.length : nl;
        continue;
      }
      if (c === '/' && text[i + 1] === '*') {
        if (!lenient.some((l) => l.message.startsWith('Comments'))) lenient.push({ message: 'Comments are not standard JSON.', offset: i });
        const end = text.indexOf('*/', i + 2);
        if (end < 0) fail('A comment is not closed.');
        i = end + 2;
        continue;
      }
      return;
    }
  };
  const str = (): { value: string; from: number; to: number } => {
    const from = i;
    if (text[i] !== '"') fail('Expected a text in double quotes.');
    i++;
    let out = '';
    for (;;) {
      const c = text[i];
      if (c === undefined || c === '\n') return fail('A text is not closed with a double quote.', from);
      if (c === '"') {
        i++;
        return { value: out, from, to: i };
      }
      if (c === '\\') {
        const e = text[i + 1];
        const simple: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
        if (e !== undefined && e in simple) {
          out += simple[e];
          i += 2;
          continue;
        }
        if (e === 'u' && /^[0-9A-Fa-f]{4}$/.test(text.slice(i + 2, i + 6))) {
          out += String.fromCharCode(parseInt(text.slice(i + 2, i + 6), 16));
          i += 6;
          continue;
        }
        fail('Invalid escape in a text.');
      }
      if (c.charCodeAt(0) < 0x20) fail('Control characters must be escaped in a text.');
      out += c;
      i++;
    }
  };
  const value = (depth: number): JsonNode => {
    if (depth > 200) fail('The file is nested too deeply.');
    ws();
    const from = i;
    const c = text[i];
    if (c === '{') {
      i++;
      const members: JsonMember[] = [];
      const obj: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
      ws();
      if (text[i] === '}') {
        i++;
        return { type: 'object', from, to: i, value: {}, members };
      }
      for (;;) {
        ws();
        if (text[i] === '}' && members.length > 0) {
          lenient.push({ message: 'Trailing commas are not standard JSON.', offset: i });
          i++;
          break;
        }
        const k = str();
        ws();
        if (text[i] !== ':') fail('Expected “:” after a key.');
        i++;
        const v = value(depth + 1);
        members.push({ key: k.value, keyFrom: k.from, keyTo: k.to, value: v });
        obj[k.value] = v.value;
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === '}') {
          i++;
          break;
        }
        fail('Expected “,” or “}”.');
      }
      // `__proto__` and friends become plain own properties, never prototypes.
      const plain: { [key: string]: JsonValue } = {};
      for (const key of Object.keys(obj)) Object.defineProperty(plain, key, { value: obj[key], enumerable: true, writable: true, configurable: true });
      return { type: 'object', from, to: i, value: plain, members };
    }
    if (c === '[') {
      i++;
      const items: JsonNode[] = [];
      ws();
      if (text[i] === ']') {
        i++;
        return { type: 'array', from, to: i, value: [], items };
      }
      for (;;) {
        ws();
        if (text[i] === ']' && items.length > 0) {
          lenient.push({ message: 'Trailing commas are not standard JSON.', offset: i });
          i++;
          break;
        }
        items.push(value(depth + 1));
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === ']') {
          i++;
          break;
        }
        fail('Expected “,” or “]”.');
      }
      return { type: 'array', from, to: i, value: items.map((n) => n.value), items };
    }
    if (c === '"') {
      const s = str();
      return { type: 'string', from, to: s.to, value: s.value };
    }
    const num = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?/.exec(text.slice(i, i + 64));
    if (num) {
      i += num[0].length;
      return { type: 'number', from, to: i, value: Number(num[0]) };
    }
    for (const [word, v] of [
      ['true', true],
      ['false', false],
      ['null', null],
    ] as const) {
      if (text.startsWith(word, i)) {
        i += word.length;
        return { type: v === null ? 'null' : 'boolean', from, to: i, value: v };
      }
    }
    return fail(c === undefined ? 'The file ends too early.' : `Unexpected “${c}”.`);
  };
  try {
    const root = value(0);
    ws();
    if (i < text.length) fail('Unexpected text after the end of the JSON value.');
    return { root, error: null, lenient };
  } catch (e) {
    if (e instanceof ParseError) return { root: null, error: { message: e.message, offset: e.offset }, lenient };
    throw e;
  }
}

/** RFC 6901 JSON pointer from path segments. */
export function jsonPointer(...segments: readonly (string | number)[]): string {
  return segments.map((s) => '/' + String(s).replace(/~/g, '~0').replace(/\//g, '~1')).join('');
}
