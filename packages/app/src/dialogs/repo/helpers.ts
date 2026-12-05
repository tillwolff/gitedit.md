/**
 * Small pure helpers for the repository flows (Welcome, Setup, clone, init). No DOM, no services.
 */

/**
 * Repository name from a clone URL (FR-REPO-02): `https://github.com/acme/platform.git` → `platform`,
 * `git@github.com:acme/platform.git` → `platform`, `ssh://git@host:22/acme/platform` → `platform`. `null` when the URL
 * has no usable last segment.
 */
export function repoNameFromUrl(url: string): string | null {
  const trimmed = url.trim().replace(/[/\\]+$/, '');
  if (!trimmed) return null;
  const last = trimmed.split(/[/:\\]/).pop() ?? '';
  const name = last.replace(/\.git$/i, '');
  return name && name !== '.' && name !== '..' ? name : null;
}

/** Joins a host folder and a child name with the separator the folder already uses (`\` for Windows paths). */
export function joinHostPath(folder: string, name: string): string {
  const sep = folder.includes('\\') && !folder.includes('/') ? '\\' : '/';
  return folder.endsWith(sep) ? `${folder}${name}` : `${folder}${sep}${name}`;
}

/** Last segment of a host path (`/home/maria/src/platform` → `platform`). */
export function hostBasename(path: string): string {
  const trimmed = path.replace(/[/\\]+$/, '');
  return trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1) || trimmed;
}

/** `1 Markdown file`, `15 Markdown files` (Setup root options). */
export function markdownFileCount(n: number): string {
  return `${n} Markdown file${n === 1 ? '' : 's'}`;
}

/** Converts sorted or unsorted highlight indices (`[0, 1, 2, 7]`) into `[start, end)` ranges (`[[0, 3], [7, 8]]`). */
export function indicesToRanges(indices: readonly number[]): [number, number][] {
  const sorted = [...new Set(indices)].sort((a, b) => a - b);
  const ranges: [number, number][] = [];
  for (const i of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && last[1] === i) last[1] = i + 1;
    else ranges.push([i, i + 1]);
  }
  return ranges;
}
