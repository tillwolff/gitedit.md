/** `diff3` 0.0.3 (isomorphic-git's text merge): the merged file as blocks of lines taken as they are, or in conflict. */
declare module 'diff3' {
  type Block<T> = { ok: T[] } | { conflict: { a: T[]; aIndex: number; o: T[]; oIndex: number; b: T[]; bIndex: number } };
  export default function diff3Merge<T>(a: readonly T[], o: readonly T[], b: readonly T[]): Block<T>[];
}
