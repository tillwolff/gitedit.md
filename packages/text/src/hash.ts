/**
 * Content hashes (IMPLEMENTATION 2.5 "Content addressing"). WebCrypto is used so the functions run in workers,
 * the renderer and Node alike. Both are async.
 *
 * - {@link gitBlobOid}: the SHA-1 git blob id of raw bytes (`sha1("blob <len>\0" + bytes)`), equal to
 *   `git hash-object`. Cache key for clean files and the `expect` hash of FileOps.
 * - {@link sha256Hex}: key for dirty/untracked content and derived caches.
 */

export type Oid = string;

export async function gitBlobOid(bytes: Uint8Array): Promise<Oid> {
  const header = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const buf = new Uint8Array(header.length + bytes.length);
  buf.set(header, 0);
  buf.set(bytes, header.length);
  return hex(await crypto.subtle.digest('SHA-1', buf));
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  return hex(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
}

/** Short form used in the UI (7 characters, like `git log --oneline`). */
export function shortOid(oid: Oid, length = 7): string {
  return oid.slice(0, length);
}

function hex(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i]!.toString(16).padStart(2, '0');
  return s;
}
