/**
 * Git's file similarity estimate (diffcore-delta.c), ported so the web engine reports the same rename scores as the
 * desktop CLI engine (D-12, IMPLEMENTATION 3.7 "History and renames", FR-DIFF-12).
 *
 * A file is cut into chunks that end at a newline or after 64 bytes; each chunk is hashed and the bytes of equal
 * hashes are summed. The bytes of the source that survive in the destination ("copied") over the larger file's size
 * is the score. In text files the CR of a CRLF is not hashed (but still counts in the size).
 */

/** Git's `MAX_SCORE`: scores run from 0 to this value; `R100` in git's output means `MAX_SCORE`. */
export const MAX_SCORE = 60000;

const HASHBASE = 107927;

/** Bytes per chunk hash: hash value -> number of bytes in chunks with that hash. */
export type SpanHash = Map<number, number>;

/** Git's `buffer_is_binary`: a NUL byte in the first 8,000 bytes. */
export function isBinaryContent(data: Uint8Array): boolean {
  const n = Math.min(data.length, 8000);
  for (let i = 0; i < n; i++) if (data[i] === 0) return true;
  return false;
}

/**
 * `hash_chars` in diffcore-delta.c. `text` skips the CR of every CRLF. git before 2.44 dropped the last chunk of a
 * file when it ended without a newline before 64 bytes (it counted only in the size); `legacyLastChunk` gives those
 * scores, for comparing with an old git.
 */
export function spanHash(data: Uint8Array, text: boolean, legacyLastChunk = false): SpanHash {
  const out: SpanHash = new Map();
  let accum1 = 0;
  let accum2 = 0;
  let n = 0;
  const add = () => {
    // (accum1 + accum2 * 0x61) as a 32-bit unsigned int, then % HASHBASE.
    const h = ((accum1 + Math.imul(accum2, 0x61)) >>> 0) % HASHBASE;
    out.set(h, (out.get(h) ?? 0) + n);
  };
  const len = data.length;
  for (let i = 0; i < len; i++) {
    const c = data[i]!;
    if (text && c === 0x0d && i + 1 < len && data[i + 1] === 0x0a) continue;
    const old1 = accum1;
    accum1 = ((accum1 << 7) ^ (accum2 >>> 25)) >>> 0;
    accum2 = ((accum2 << 7) ^ (old1 >>> 25)) >>> 0;
    accum1 = (accum1 + c) >>> 0;
    if (++n < 64 && c !== 0x0a) continue;
    add();
    n = 0;
    accum1 = 0;
    accum2 = 0;
  }
  if (n > 0 && !legacyLastChunk) add();
  return out;
}

/** `diffcore_count_changes`: bytes of `src` found again in `dst`. */
export function copiedBytes(src: SpanHash, dst: SpanHash): number {
  let copied = 0;
  for (const [h, s] of src) {
    const d = dst.get(h);
    if (d !== undefined) copied += Math.min(s, d);
  }
  return copied;
}

/** A file as rename detection sees it: its size and (lazily) its chunk hashes. */
export interface SimilaritySide {
  readonly size: number;
  hash(): SpanHash | Promise<SpanHash>;
}

/**
 * `estimate_similarity` in diffcore-rename.c: 0 to {@link MAX_SCORE}. Pairs whose sizes differ too much for
 * `minScore` are rejected (0) before their content is read.
 */
export async function estimateSimilarity(src: SimilaritySide, dst: SimilaritySide, minScore: number): Promise<number> {
  const max = Math.max(src.size, dst.size);
  const base = Math.min(src.size, dst.size);
  // git: if (max_size * (MAX_SCORE - minimum_score) < delta_size * MAX_SCORE) return 0
  if (max * (MAX_SCORE - minScore) < (max - base) * MAX_SCORE) return 0;
  if (dst.size === 0) return 0;
  const copied = copiedBytes(await src.hash(), await dst.hash());
  return Math.floor((copied * MAX_SCORE) / max);
}

/** The percentage git prints (`R087`, porcelain v2 `R87`): `score * 100 / MAX_SCORE`, rounded down. */
export function similarityPercent(score: number): number {
  return Math.floor((score * 100) / MAX_SCORE);
}
