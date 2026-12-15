import { describe, expect, it } from 'vitest';
import { normalizeUri } from '../src/links';

/** The ASCII characters `micromark-util-sanitize-uri` leaves as they are (its `[!#$&-;=?-Z_a-z~]`, written out). */
const KEPT = "!#$&'()*+,-./0123456789:;=?@ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz~";

describe('normalizeUri', () => {
  it('keeps exactly the characters micromark keeps and encodes every other ASCII character (CodeQL: overly permissive range)', () => {
    for (let code = 0; code < 128; code++) {
      const c = String.fromCharCode(code);
      if (c === '%') continue;
      expect(normalizeUri(`a${c}b`), `character ${code}`).toBe(`a${KEPT.includes(c) ? c : encodeURIComponent(c)}b`);
    }
  });
});
