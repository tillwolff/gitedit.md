/**
 * `set_front_matter` (FR-AI-23): sets or removes top-level YAML front matter fields with line-level edits, so other
 * fields, comments and their formatting stay byte for byte (FR-EDIT-02). Returns one text edit over the front matter
 * block (or a new block at the top), or `null` when nothing changes.
 */

const FENCE = '---';

export function applyFrontMatter(text: string, fields: Readonly<Record<string, unknown>>): { from: number; to: number; insert: string } | null {
  const block = findBlock(text);
  if (!block) {
    const lines = Object.entries(fields)
      .filter(([, v]) => v !== null && v !== undefined)
      .map(([k, v]) => `${key(k)}: ${yamlValue(v)}`);
    if (!lines.length) return null;
    return { from: 0, to: 0, insert: `${FENCE}\n${lines.join('\n')}\n${FENCE}\n\n` };
  }
  const lines = text.slice(block.bodyFrom, block.bodyTo).split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  for (const [name, value] of Object.entries(fields)) {
    const at = lines.findIndex((l) => topLevelKey(l) === name);
    if (at < 0) {
      if (value !== null && value !== undefined) lines.push(`${key(name)}: ${yamlValue(value)}`);
      continue;
    }
    // The field's own lines: its key line and the indented or list lines under it.
    let end = at + 1;
    while (end < lines.length && (/^\s+\S/.test(lines[end]!) || /^-\s/.test(lines[end]!) || lines[end] === '')) {
      if (lines[end] === '' && !(end + 1 < lines.length && /^\s+\S|^-\s/.test(lines[end + 1]!))) break;
      end++;
    }
    if (value === null || value === undefined) lines.splice(at, end - at);
    else lines.splice(at, end - at, `${key(name)}: ${yamlValue(value)}`);
  }
  const body = lines.length ? `${lines.join('\n')}\n` : '';
  if (body === text.slice(block.bodyFrom, block.bodyTo)) return null;
  return { from: block.bodyFrom, to: block.bodyTo, insert: body };
}

/** The front matter block: `---` on the first line, up to the next `---` or `...` line. */
function findBlock(text: string): { readonly bodyFrom: number; readonly bodyTo: number } | null {
  if (!text.startsWith(`${FENCE}\n`)) return null;
  const bodyFrom = FENCE.length + 1;
  let i = bodyFrom;
  while (i <= text.length) {
    const nl = text.indexOf('\n', i);
    const line = text.slice(i, nl < 0 ? text.length : nl);
    if (line === FENCE || line === '...') return { bodyFrom, bodyTo: i };
    if (nl < 0) return null;
    i = nl + 1;
  }
  return null;
}

function topLevelKey(line: string): string | null {
  const m = /^("([^"]+)"|'([^']+)'|([^\s:#][^:#]*?))\s*:(\s|$)/.exec(line);
  if (!m) return null;
  return m[2] ?? m[3] ?? m[4] ?? null;
}

function key(name: string): string {
  return /^[A-Za-z_][\w-]*$/.test(name) ? name : JSON.stringify(name);
}

/** A YAML flow value: plain scalars where safe, JSON-quoted strings otherwise, flow lists. */
export function yamlValue(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  if (Array.isArray(v)) return `[${v.map(yamlValue).join(', ')}]`;
  if (typeof v === 'object')
    return `{ ${Object.entries(v as Record<string, unknown>)
      .map(([k, x]) => `${key(k)}: ${yamlValue(x)}`)
      .join(', ')} }`;
  const s = String(v);
  const plain =
    s !== '' &&
    !/^[\s\-?:,[\]{}#&*!|>'"%@`]/.test(s) &&
    !/[:#]\s|\s$|[\n\r\t]/.test(s) &&
    !s.endsWith(':') &&
    !/^(true|false|yes|no|on|off|null|~)$/i.test(s) &&
    !/^[-+]?(\d|\.\d)/.test(s);
  return plain ? s : JSON.stringify(s);
}
