/** Helpers the CLI engine (`./cli`) and the web engine (`./web`) share, so both word and classify things alike. */

/** Bytes as a string of one char (U+0000 to U+00FF) per byte: `\n` still splits lines and names that are not UTF-8 survive a round trip. */
export function toByteString(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return s;
}

/** The bytes of a {@link toByteString} string. */
export function fromByteString(s: string): Uint8Array {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
  return b;
}

/** `a.md`, `a.md and b.md`, `a.md and 2 other files`: the files a message names. */
export function fileList(paths: readonly string[]): string {
  return paths.length <= 2 ? paths.join(' and ') : `${paths[0]} and ${paths.length - 1} other files`;
}

/** The error code for a ref the remote refused: its `reason` and the remote's messages (`GH006` is GitHub's protected branch). */
export function pushRejectionCode(reason: string, remoteMessages: readonly string[]): 'PROTECTED_BRANCH' | 'NON_FAST_FORWARD' | 'REMOTE_REJECTED' {
  const text = `${reason}\n${remoteMessages.join('\n')}`;
  return /protected|GH006|GH013/i.test(text)
    ? 'PROTECTED_BRANCH'
    : /non-fast-forward|fetch first|stale info|already exists|updated since checkout/i.test(reason)
      ? 'NON_FAST_FORWARD'
      : 'REMOTE_REJECTED';
}
