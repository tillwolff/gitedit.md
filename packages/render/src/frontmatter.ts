import type { FrontMatter } from '@gitedit/markdown';
import type { FrontMatterView, PropertyKind, PropertyView } from './types';

/**
 * Front matter as a properties view (FR-MD-03, Main.md §2.4 item 1): every key in source order; `title` and
 * `description` are not pills (the title is the H1, the description is page metadata).
 */
const NOT_PILLS = new Set(['title', 'description']);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[Tt ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/;

export function propertyView(key: string, value: unknown): PropertyView {
  return { key, value, kind: kindOf(value), display: display(value) };
}

function kindOf(value: unknown): PropertyKind {
  if (value === null || value === undefined) return 'null';
  if (value instanceof Date) return 'date';
  if (Array.isArray(value)) return 'list';
  switch (typeof value) {
    case 'number':
    case 'bigint':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'string':
      return ISO_DATE.test(value) ? 'date' : 'string';
    case 'object':
      return 'object';
    default:
      return 'string';
  }
}

function display(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString().slice(0, 10);
  if (Array.isArray(value)) return value.map((v) => (typeof v === 'object' && v !== null ? JSON.stringify(v) : display(v))).join(', ');
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

export function frontMatterView(fm: FrontMatter | null): FrontMatterView | null {
  if (!fm) return null;
  const properties = Object.entries(fm.data ?? {}).map(([k, v]) => propertyView(k, v));
  return {
    properties,
    pills: properties.filter((p) => !NOT_PILLS.has(p.key)),
    // The YAML parser counts lines inside the value; the page line adds the opening `---` fence.
    error: fm.error ? { message: fm.error.message, line: fm.error.line + 1 } : null,
  };
}
