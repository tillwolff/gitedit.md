import type { RelPath } from '@gitedit/platform';
import type { ProblemAction } from '../types';

/** Actions most problems offer (FR-CHECK-08). */
export const DEFAULT_ACTIONS: readonly ProblemAction[] = ['ignore-once', 'ignore-rule-page', 'disable-rule'];

/**
 * Optimal string alignment distance (Levenshtein plus adjacent swaps), or `max + 1` as soon as it exceeds `max`.
 * Banded, O(length × max).
 */
export function editDistance(a: string, b: string, max: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const n = a.length;
  const m = b.length;
  let prev2: number[] = [];
  let prev: number[] = Array.from({ length: m + 1 }, (_, j) => j);
  for (let i = 1; i <= n; i++) {
    const cur: number[] = Array.from({ length: m + 1 }, () => max + 1);
    cur[0] = i;
    let rowMin = cur[0];
    const lo = Math.max(1, i - max);
    const hi = Math.min(m, i + max);
    for (let j = lo; j <= hi; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2]! + 1);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return Math.min(prev[m]!, max + 1);
}

export const basenameOf = (p: RelPath): string => p.slice(p.lastIndexOf('/') + 1);
export const dirnameOf = (p: RelPath): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
export const extOf = (p: RelPath): string => {
  const b = basenameOf(p);
  const dot = b.lastIndexOf('.');
  return dot > 0 ? b.slice(dot).toLowerCase() : '';
};
export const stemOf = (p: RelPath): string => {
  const b = basenameOf(p);
  const dot = b.lastIndexOf('.');
  return dot > 0 ? b.slice(0, dot) : b;
};

/** Folder page file names (case-insensitive): a folder's README.md / index.md. */
export function isFolderPageFile(p: RelPath): boolean {
  return /^(?:readme|index|_index)\.(?:md|markdown)$/i.test(basenameOf(p));
}

/** Upper-case first letter (keeps the rest). */
export const capitalize = (s: string): string => (s === '' ? s : s[0]!.toUpperCase() + s.slice(1));

/** The display name of a language tag ("en-US" → "English"), falling back to the tag. */
export function languageName(tag: string): string {
  const base = tag.split(/[-_]/)[0]!.toLowerCase();
  try {
    displayNames ??= new Intl.DisplayNames(['en'], { type: 'language' });
    const name = displayNames.of(base);
    if (name && name.toLowerCase() !== base) return name;
  } catch {
    // Intl.DisplayNames unavailable or the tag invalid: use the tag.
  }
  return tag;
}

let displayNames: Intl.DisplayNames | undefined;

/**
 * An intersection test over many ranges in O(log n): the ranges are merged once, then `[from, to)` is looked up by
 * binary search. A range touches `[from, to)` when `r.from < to && from < r.to`.
 */
export function rangeSet(ranges: readonly { readonly from: number; readonly to: number }[]): (from: number, to: number) => boolean {
  const sorted = ranges.filter((r) => r.to > r.from).sort((a, b) => a.from - b.from);
  const merged: { from: number; to: number }[] = [];
  for (const r of sorted) {
    const last = merged[merged.length - 1];
    if (last && r.from <= last.to) last.to = Math.max(last.to, r.to);
    else merged.push({ from: r.from, to: r.to });
  }
  return (from, to) => {
    // First merged range ending after `from`.
    let lo = 0;
    let hi = merged.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (merged[mid]!.to <= from) lo = mid + 1;
      else hi = mid;
    }
    const r = merged[lo];
    return r !== undefined && r.from < to;
  };
}
