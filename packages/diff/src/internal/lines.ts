import { Interner } from './hash';

/**
 * Splits canonical text into records the way xdiff does: every record keeps its `\n`; a last line without a line
 * break is a record of its own (and differs from the same text with a break). `''` has no records.
 */
export function splitRecords(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) {
    out.push(text.slice(start, i + 1));
    start = i + 1;
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

/** A record without its line break. */
export function stripEol(record: string): string {
  return record.endsWith('\n') ? record.slice(0, -1) : record;
}

/** Whitespace-insensitive comparison key (`git diff -w`): all whitespace removed, line break ignored. */
export function wsKey(record: string): string {
  return record.replace(/\s+/g, '');
}

/** Class ids for one or more record lists, sharing one interner so equal records get equal ids. */
export function classify(lists: readonly (readonly string[])[], key: (r: string) => string = (r) => r): Int32Array[] {
  const interner = new Interner();
  return lists.map((list) => {
    const ids = new Int32Array(list.length);
    for (let i = 0; i < list.length; i++) ids[i] = interner.id(key(list[i]!));
    return ids;
  });
}
