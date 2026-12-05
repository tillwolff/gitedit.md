/**
 * Conflict markers in a working-tree file (git's merge output): `<<<<<<< label`, optional `||||||| label` (diff3),
 * `=======`, `>>>>>>> label`, each exactly `size` characters (git's default 7) followed by a space or the line end.
 * Malformed or unterminated blocks stay plain text, so nothing is lost.
 */
import { splitRecords } from './lines';

export type MarkerPart =
  | { readonly kind: 'clean'; readonly text: string }
  | {
      readonly kind: 'conflict';
      /** Exact section texts including line breaks. */
      readonly mine: string;
      readonly base: string | null;
      readonly theirs: string;
      readonly labels: { readonly mine: string; readonly base: string | null; readonly theirs: string };
    };

function marker(line: string, ch: string, size: number): string | null {
  const body = line.endsWith('\n') ? line.slice(0, -1) : line;
  if (body.length < size || body.slice(0, size) !== ch.repeat(size)) return null;
  if (body.length === size) return '';
  if (body[size] !== ' ') return null;
  return body.slice(size + 1);
}

export function parseMarkers(text: string, size = 7): MarkerPart[] {
  const lines = splitRecords(text);
  const parts: MarkerPart[] = [];
  let clean = '';
  let i = 0;
  while (i < lines.length) {
    const start = marker(lines[i]!, '<', size);
    if (start === null) {
      clean += lines[i++];
      continue;
    }
    // Find the block's structure; bail out to plain text if it is incomplete.
    let j = i + 1;
    let mine = '';
    let base: string | null = null;
    let baseLabel: string | null = null;
    let theirs = '';
    let theirsLabel: string | null = null;
    let state: 'mine' | 'base' | 'theirs' = 'mine';
    for (; j < lines.length; j++) {
      const l = lines[j]!;
      if (marker(l, '<', size) !== null) break;
      if (state === 'mine' && marker(l, '|', size) !== null) {
        state = 'base';
        base = '';
        baseLabel = marker(l, '|', size);
        continue;
      }
      if (state !== 'theirs' && marker(l, '=', size) === '') {
        state = 'theirs';
        continue;
      }
      if (state === 'theirs') {
        const end = marker(l, '>', size);
        if (end !== null) {
          theirsLabel = end;
          break;
        }
      }
      if (state === 'mine') mine += l;
      else if (state === 'base') base += l;
      else theirs += l;
    }
    if (theirsLabel === null) {
      clean += lines[i++];
      continue;
    }
    if (clean) parts.push({ kind: 'clean', text: clean });
    clean = '';
    parts.push({ kind: 'conflict', mine, base, theirs, labels: { mine: start, base: baseLabel, theirs: theirsLabel } });
    i = j + 1;
  }
  if (clean) parts.push({ kind: 'clean', text: clean });
  return parts;
}
