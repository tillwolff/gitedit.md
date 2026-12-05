import { diagramFormatOf, type DiagramFormat } from '@gitedit/drawio';
import type { TreeSnapshot } from '@gitedit/workspace';

/**
 * File names for "New diagram" from the page tree (FR-DIO-03). The name field holds the stem (`diagram`); the
 * extension comes from the configured default format, unless the name already ends in a diagram extension
 * (`flow.drawio.png` picks that format).
 */

/** `flow` → `flow.drawio.svg`; `flow.drawio.png` stays as typed. */
export function diagramFileName(input: string, defaultFormat: DiagramFormat): string {
  const name = input.trim();
  return diagramFormatOf(name) ? name : `${name}.${defaultFormat}`;
}

/** Whether `path` (or a path that differs only in case) is already a file or folder in the tree. */
export function isPathTaken(tree: TreeSnapshot | null, path: string): boolean {
  if (!tree) return false;
  const want = path.toLowerCase();
  for (const n of tree.nodes.values()) {
    if (n.path.toLowerCase() === want || n.pagePath?.toLowerCase() === want) return true;
  }
  return false;
}

/** The first free stem in `folder`: `diagram`, `diagram-2`, `diagram-3`, … */
export function suggestDiagramStem(tree: TreeSnapshot | null, folder: string, format: DiagramFormat, base = 'diagram'): string {
  const join = (name: string) => (folder ? `${folder}/${name}` : name);
  for (let i = 1; i < 1000; i++) {
    const stem = i === 1 ? base : `${base}-${i}`;
    if (!isPathTaken(tree, join(`${stem}.${format}`))) return stem;
  }
  return `${base}-${Date.now()}`;
}

/**
 * The new file name for "Rename…" in the diagram editor: the name field holds the stem (`overview`) and the file keeps
 * its format (`overview.drawio.svg` → `flow.drawio.svg`); a name typed with that ending stays as typed. `null` when
 * the name ends in another diagram format (the bytes are that format's, so the ending cannot change by a rename).
 */
export function renamedDiagramFileName(input: string, format: DiagramFormat): string | null {
  const name = input.trim();
  const typed = diagramFormatOf(name);
  if (typed === null) return `${name}.${format}`;
  return typed === format ? name : null;
}

/** The stem of a diagram file name (`overview.drawio.svg` → `overview`). */
export function diagramStem(fileName: string): string {
  const format = diagramFormatOf(fileName);
  return format ? fileName.slice(0, fileName.length - format.length - 1) : fileName;
}
