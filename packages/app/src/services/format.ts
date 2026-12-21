/**
 * Display formatting used across screens (design copy). Pure functions; `now` is injected for tests (the mock clock
 * is 2026-09-28T10:00:00Z).
 */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `Sep 24`, or `Sep 24, 2025` when not in the current year (Main "Last change", Folder rows, CommitPicker). */
export function shortDate(iso: string, now: Date): string {
  const d = new Date(iso);
  const base = `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
  return d.getUTCFullYear() === now.getUTCFullYear() ? base : `${base}, ${d.getUTCFullYear()}`;
}

/** `Sep 12, 2026` (History banner). */
export function longDate(iso: string): string {
  const d = new Date(iso);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

/** Welcome recent list: `2 hours ago` (same day), `Yesterday`, else `Sep 21`. */
export function recentLabel(iso: string, now: Date): string {
  const d = new Date(iso);
  const sameDay = d.toISOString().slice(0, 10) === now.toISOString().slice(0, 10);
  if (sameDay) {
    const mins = Math.max(0, Math.round((now.getTime() - d.getTime()) / 60000));
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins} min ago`;
    const h = Math.round(mins / 60);
    return `${h} hour${h === 1 ? '' : 's'} ago`;
  }
  const y = new Date(now);
  y.setUTCDate(y.getUTCDate() - 1);
  if (d.toISOString().slice(0, 10) === y.toISOString().slice(0, 10)) return 'Yesterday';
  return shortDate(iso, now);
}

/** Status bar / Branch menu: `4 min ago`, `just now`, `2 hours ago`, `Sep 21`. */
export function agoLabel(iso: string | null, now: Date): string {
  if (!iso) return 'never';
  const mins = Math.round((now.getTime() - new Date(iso).getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const h = Math.round(mins / 60);
  if (h < 24) return `${h} hour${h === 1 ? '' : 's'} ago`;
  const days = Math.round(h / 24);
  if (days < 7) return `${days} day${days === 1 ? '' : 's'} ago`;
  return shortDate(iso, now);
}

/**
 * `84 KB`, `1.2 MB`, in 1024-byte units like the file managers and the config's `warnSizeKB` (the board's 84 KB
 * pipeline.png is 85,967 bytes).
 */
export function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** A repository path as the docs show it: relative to the docs root (`guides/deploy.md`); paths outside it stay whole. */
export function stripDocsRoot(path: string, docsRoot: string): string {
  return docsRoot && path.startsWith(`${docsRoot}/`) ? path.slice(docsRoot.length + 1) : path;
}

/** `↑2 ↓0` (U+2191, U+2193). */
export function syncLabel(ahead: number, behind: number): string {
  return `↑${ahead} ↓${behind}`;
}

/** Singular/plural helper: `plural(1, 'page')` → `1 page`, `plural(3, 'page')` → `3 pages`. */
export function plural(n: number, word: string, pluralWord = `${word}s`): string {
  return `${n} ${n === 1 ? word : pluralWord}`;
}

/** `14:32` (local time). */
export function timeOfDay(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** `saved at 14:32` (local time) for recovery draft notices (NFR-05); deterministic for a given timestamp. */
export function draftTimeLabel(iso: string): string {
  if (Number.isNaN(new Date(iso).getTime())) return 'saved earlier';
  return `saved at ${timeOfDay(iso)}`;
}
