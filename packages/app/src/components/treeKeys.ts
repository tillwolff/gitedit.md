import type { KeyboardEvent } from 'react';

/**
 * The WAI-ARIA tree keys of a flat `role="tree"` whose rows are `treeitem`s with `aria-level` (the Changes and Compare
 * file trees; NFR-11): ↑ / ↓ the row above / below, Home / End the first / last row, → opens a closed folder and goes
 * into an open one (its first child), ← closes an open folder and goes from a file or a closed folder to its parent
 * row. Enter and Space are the row's own. Keys with Alt, Ctrl or Meta are left alone, for the window's shortcuts (Alt ↓ /
 * Alt ↑: the diff's next / previous change). Returns whether it took the key.
 */
export function treeRowKeyDown(
  e: KeyboardEvent<HTMLElement>,
  row: { readonly hasChildren: boolean; readonly open: boolean; readonly toggle: () => void },
): boolean {
  if (e.altKey || e.ctrlKey || e.metaKey) return false;
  const el = e.currentTarget;
  const items = [...(el.closest('[role="tree"]')?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? [])];
  const k = items.indexOf(el);
  const level = Number(el.getAttribute('aria-level'));
  const levelOf = (x: HTMLElement | undefined) => Number(x?.getAttribute('aria-level'));
  let target: HTMLElement | undefined;
  if (e.key === 'ArrowDown') target = items[Math.min(items.length - 1, k + 1)];
  else if (e.key === 'ArrowUp') target = items[Math.max(0, k - 1)];
  else if (e.key === 'Home') target = items[0];
  else if (e.key === 'End') target = items[items.length - 1];
  else if (e.key === 'ArrowRight' && row.hasChildren) {
    if (!row.open) row.toggle();
    else if (levelOf(items[k + 1]) > level) target = items[k + 1];
  } else if (e.key === 'ArrowLeft') {
    if (row.hasChildren && row.open) row.toggle();
    else target = items.slice(0, Math.max(0, k)).findLast((x) => levelOf(x) < level);
  } else return false;
  e.preventDefault();
  target?.focus();
  return true;
}
