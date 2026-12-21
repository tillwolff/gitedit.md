/** `true` for an `AbortSignal` of this realm (internal: shared by the rpc and the switchable rpc). */
export function isAbortSignal(v: unknown): v is AbortSignal {
  return typeof AbortSignal !== 'undefined' && v instanceof AbortSignal;
}
