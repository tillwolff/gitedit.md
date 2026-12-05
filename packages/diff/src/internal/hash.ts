/**
 * Fast synchronous string hash (cyrb53 variant) for block identity (`BlockRef.hash` / `normHash`). Not
 * cryptographic; 53 bits make collisions between the blocks of two page versions practically impossible.
 */
export function hashString(s: string, seed = 0): string {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const n = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return n.toString(36);
}

/** Interns strings to dense integer ids (equal strings → equal ids). */
export class Interner {
  readonly #ids = new Map<string, number>();

  id(key: string): number {
    let v = this.#ids.get(key);
    if (v === undefined) {
      v = this.#ids.size;
      this.#ids.set(key, v);
    }
    return v;
  }

  get size(): number {
    return this.#ids.size;
  }
}
