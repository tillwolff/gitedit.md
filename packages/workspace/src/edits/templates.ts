import { isGitEditError, type FileSystem, type RelPath } from '@gitedit/platform';
import { extractTitle, locateFrontMatter, plainSafe } from '@gitedit/markdown';
import { tryDecode } from '@gitedit/text';
import type { ResolvedConfig } from '../config';

/**
 * Page templates (FR-UX-02, IMPLEMENTATION 3.8 "Templates live in `templatesDir`, with logic-free placeholders"):
 * Markdown files in `pages.templatesDir` (default `.gitedit/templates`), offered on "New page". Placeholders:
 * `{{title}}`, `{{date}}` (`YYYY-MM-DD`, local), `{{author}}` (git `user.name`, empty when unknown); spaces inside
 * the braces are allowed; unknown placeholders stay as written. Inside YAML front matter values are quoted when
 * plain YAML would change their meaning.
 */

export interface PageTemplate {
  readonly path: RelPath;
  /** File name without `.md` (`adr`, `runbook`). */
  readonly name: string;
  /** The template's own title (front matter `title` → first H1 → file name), placeholders unexpanded. */
  readonly title: string;
}

/** Lists the templates of the repository (empty when the folder does not exist). */
export async function listPageTemplates(fs: Pick<FileSystem, 'readDir' | 'readFile'>, config: ResolvedConfig): Promise<PageTemplate[]> {
  const dir = config.repo.pages.templatesDir;
  let entries;
  try {
    entries = await fs.readDir(dir);
  } catch (err) {
    if (isGitEditError(err, 'NOT_FOUND')) return [];
    throw err;
  }
  const out: PageTemplate[] = [];
  for (const e of entries) {
    if (e.kind !== 'file' || !/\.(md|markdown)$/i.test(e.name)) continue;
    const path = dir === '' ? e.name : `${dir}/${e.name}`;
    const text = tryDecode(await fs.readFile(path))?.text ?? '';
    out.push({ path, name: e.name.replace(/\.(md|markdown)$/i, ''), title: extractTitle(text, e.name) });
  }
  return out;
}

const PLACEHOLDER = /\{\{\s*(title|date|author)\s*\}\}/g;

export function localDateString(now: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** Expands the placeholders of a template text (canonical LF text). */
export function fillTemplate(text: string, vars: { readonly title: string; readonly now: Date; readonly author: string | null }): string {
  const values: Record<string, string> = { title: vars.title, date: localDateString(vars.now), author: vars.author ?? '' };
  const fm = locateFrontMatter(text);
  const fmTo = fm ? fm.range.to : 0;
  return text.replace(PLACEHOLDER, (all: string, key: string, offset: number) => {
    const value = values[key] ?? all;
    if (offset >= fmTo || key === 'date') return value;
    // Inside YAML: a placeholder that is the whole plain value gets quoted when needed.
    const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
    const before = text.slice(lineStart, offset);
    const lineEnd = text.indexOf('\n', offset);
    const after = text.slice(offset + all.length, lineEnd < 0 ? text.length : lineEnd);
    const wholeValue = /:\s*$/.test(before) && after.trim() === '';
    return wholeValue && !plainSafe(value, false) ? JSON.stringify(value) : value;
  });
}
