/**
 * Mermaid sources for AI diagram tools (FR-AI-43, D-43), ported from jgraph/drawio-mcp's `shared/mermaid-elk.js` and
 * the Mermaid check of its app server at 1feb159 (Apache-2.0, see `webapp/gitedit/ai/LICENSE.drawio-mcp.txt`; modified:
 * TypeScript; the config is read as draw.io 32.6.1's Mermaid converter reads it, so only a layout the source really
 * selects is kept and the agent is told when draw.io will not use ELK). DOM-free and Node-free.
 */

/**
 * The first words of the Mermaid diagram types draw.io converts, lowercased as {@link mermaidDiagramType} returns them
 * (drawio-mcp's `MERMAID_DIAGRAM_TYPES`).
 */
const MERMAID_DIAGRAM_TYPES: ReadonlySet<string> = new Set([
  'flowchart',
  'graph',
  'sequencediagram',
  'classdiagram',
  'classdiagram-v2',
  'statediagram',
  'statediagram-v2',
  'erdiagram',
  'gantt',
  'pie',
  'journey',
  'gitgraph',
  'mindmap',
  'timeline',
  'quadrantchart',
  'xychart',
  'xychart-beta',
  'sankey',
  'sankey-beta',
  'requirementdiagram',
  'c4context',
  'c4container',
  'c4component',
  'c4dynamic',
  'c4deployment',
  'block',
  'block-beta',
  'architecture',
  'architecture-beta',
  'packet',
  'packet-beta',
  'kanban',
  'radar',
  'radar-beta',
  'treemap',
  'treemap-beta',
  'treeview-beta',
  'venn-beta',
  'ishikawa-beta',
  'zenuml',
  'wardley-beta',
  'eventmodeling',
]);

/**
 * The diagram type keyword of a Mermaid source, lowercased (`flowchart`, `sequencediagram`, …), or `''` (draw.io's
 * `EditorUi.getMermaidDiagramType`): blank lines and `%%` comments are skipped, then a frontmatter block, then the first
 * word of the first content line is the type.
 */
export function mermaidDiagramType(text: string): string {
  const lines = text.split('\n');
  let k = 0;
  const skip = () => {
    while (k < lines.length && (lines[k]!.trim() === '' || lines[k]!.startsWith('%%'))) k++;
  };
  skip();
  if (k < lines.length && lines[k]!.trim() === '---') {
    do k++;
    while (k < lines.length && lines[k]!.trim() !== '---');
    k++;
    skip();
  }
  if (k >= lines.length) return '';
  const first = lines[k]!.trim().toLowerCase();
  const sp = first.indexOf(' ');
  return first.slice(0, sp > 0 ? sp : first.length);
}

/**
 * Whether `text` starts like Mermaid that draw.io converts: its diagram type keyword (drawio-mcp's `isMermaidSource`).
 * It says nothing about draw.io XML inside it (a label may mention `<mxGraphModel>`); see `hasDiagramXml`.
 */
export function isMermaidSource(text: string): boolean {
  return MERMAID_DIAGRAM_TYPES.has(mermaidDiagramType(text));
}

/**
 * Whether `text` is a Mermaid flowchart as draw.io's Mermaid converter detects it ({@link converterKeyword}):
 * `flowchart`, `graph`, or `flowchart-elk`, which it converts as a flowchart laid out with ELK. The types `postLayout`
 * applies to, as in drawio-mcp's `mermaid-elk.js`; draw.io 32.6.1's converter also lays out class, state, ER and
 * requirement diagrams with ELK when their own config selects it.
 */
export function isFlowchartSource(text: string): boolean {
  const type = converterKeyword(text);
  return type === 'flowchart' || type === 'graph' || type === 'flowchart-elk';
}

/** What draw.io's Mermaid parser turns into a space before it reads a source (`B()` in draw.io 32.6.1). */
const ODD_SPACES = /[\v\f\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/g;
/** What it removes. */
const ZERO_WIDTH = /[\u200b-\u200d\u2060\ufeff]/g;

/** `text` as draw.io's Mermaid parser reads it: unusual spaces as spaces, no zero-width characters. */
function cleaned(text: string): string {
  return text.replace(ODD_SPACES, ' ').replace(ZERO_WIDTH, '');
}

/**
 * The diagram keyword as draw.io's Mermaid converter detects it (`detectType`, draw.io 32.6.1), lowercased: of the
 * cleaned, trimmed source, blank lines, `%%` comments and `%%{…}%%` directives (also indented, and over several lines)
 * are skipped, then one frontmatter block and those again, then a line `mermaid`; the first word of the next line,
 * without a trailing `:`, is the keyword. {@link mermaidDiagramType} is draw.io's other, simpler reading, which its
 * error messages use.
 */
function converterKeyword(text: string): string {
  const lines = cleaned(text).trim().split('\n');
  let k = 0;
  const skip = () => {
    while (k < lines.length) {
      const line = lines[k]!.trim();
      if (line.startsWith('%%{')) {
        while (k < lines.length && !lines[k]!.includes('}%%')) k++;
        k++;
      } else if (line === '' || line.startsWith('%%')) k++;
      else break;
    }
  };
  skip();
  if (k < lines.length && lines[k]!.trim() === '---') {
    do k++;
    while (k < lines.length && lines[k]!.trim() !== '---');
    k++;
    skip();
  }
  if (k < lines.length && lines[k]!.trim() === 'mermaid') k++;
  const word = (lines[k] ?? '').trim().split(/\s+/)[0]!;
  return (word.endsWith(':') ? word.slice(0, -1) : word).toLowerCase();
}

type Config = { [key: string]: unknown };
const isConfig = (v: unknown): v is Config => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A value draw.io's merge merges into (an object or an array), not one it replaces. */
const isMergeable = (v: unknown): v is Config => typeof v === 'object' && v !== null;
/**
 * draw.io's merge of Mermaid configs: objects (and arrays) merge key by key, other values replace. Like draw.io's, it
 * skips `__proto__`, `constructor` and `prototype`, so a config can never reach or replace `Object.prototype`.
 */
function merge(into: Config, from: Config): void {
  for (const key of Object.keys(from)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const value = from[key];
    const old = into[key];
    if (isMergeable(value) && isMergeable(old)) merge(old, value);
    else into[key] = value;
  }
}

/**
 * A value of draw.io's frontmatter reader: `true`, `false`, `null`, a number, JSON in `[…]` or `{…}`, quoted or plain
 * text. A `[…]` that is not JSON is a list of its comma-separated items; draw.io reads each item as a value again,
 * which takes quadratic time on nested brackets, but nothing in a list selects a layout, so they stay text here. The
 * one difference: on a list nested thousands of levels deep draw.io runs out of stack and ignores the frontmatter,
 * which this reader still reads.
 */
function yamlValue(v: string): unknown {
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v === 'null') return null;
  if (v.startsWith('[') && v.endsWith(']'))
    try {
      return JSON.parse(v);
    } catch {
      return v
        .slice(1, -1)
        .split(',')
        .map((item) => item.trim());
    }
  if (v.startsWith('{') && v.endsWith('}'))
    try {
      return JSON.parse(v);
    } catch {
      // Text, as draw.io reads it.
    }
  if (v !== '' && !Number.isNaN(Number(v))) return Number(v);
  return (v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'")) ? v.slice(1, -1) : v;
}

/** Where the last root `config` key of a frontmatter body is: its line, indent, value and the indent of its first child. */
interface ConfigLine {
  readonly start: number;
  readonly end: number;
  readonly indent: number;
  readonly value: string;
  child: number | null;
}

/**
 * draw.io's frontmatter reader (`W()` in draw.io 32.6.1), assignment for assignment: nested objects by indentation, one
 * `key: value` per line, `- ` items added to the key before them. Also where the last root `config` key is, for
 * {@link withElkLayout}. Throws where draw.io's reader throws, after which draw.io ignores the frontmatter: its clean-up
 * calls each object's `hasOwnProperty`, which a key of that name replaces (but see {@link yamlValue} on deep lists).
 */
function readFrontmatter(body: string): { object: Config; config: ConfigLine | null } {
  const root: Config = {};
  const stack: { indent: number; obj: Config; lastKey?: string }[] = [{ indent: -1, obj: root }];
  let config: ConfigLine | null = null;
  for (let start = 0; start < body.length;) {
    const nl = body.indexOf('\n', start);
    const end = nl < 0 ? body.length : nl + 1;
    const line = cleaned(body.slice(start, nl < 0 ? body.length : nl));
    const lineStart = start;
    start = end;
    const text = line.replace(/^\s+/, '');
    const indent = line.length - text.length;
    const colon = text.indexOf(':');
    const item = text.startsWith('- ');
    if (!text || text.startsWith('#') || (!item && colon < 0)) continue;
    while (stack.length > 1 && stack.at(-1)!.indent >= indent) stack.pop();
    const top = stack.at(-1)!;
    if (config && config.child === null) config.child = indent > config.indent ? indent : config.indent + 2;
    if (item) {
      if (top.lastKey === undefined) continue;
      const list = top.obj[top.lastKey];
      const value = yamlValue(text.slice(2).trim());
      if (Array.isArray(list)) list.push(value);
      else top.obj[top.lastKey] = [value];
      continue;
    }
    const key = text.slice(0, colon).trim();
    const value = text.slice(colon + 1).trim();
    top.lastKey = key;
    if (stack.length === 1 && key === 'config') config = { start: lineStart, end, indent, value, child: null };
    // Plain assignment, as draw.io's: a key `__proto__` gives this (fresh) object a prototype, nothing more.
    if (value === '') {
      const obj: Config = {};
      top.obj[key] = obj;
      stack.push({ indent, obj });
    } else top.obj[key] = yamlValue(value);
  }
  checkLikeDrawio(root);
  return { object: root, config };
}

/** draw.io's clean-up after reading a frontmatter (`B()`), which throws on an object with a key `hasOwnProperty`. */
function checkLikeDrawio(value: unknown): void {
  if (!isConfig(value)) return;
  const obj = value as Config & { hasOwnProperty(key: string): boolean };
  // oxlint-disable-next-line guard-for-in -- draw.io's own loop, inherited keys included
  for (const key in obj) {
    // oxlint-disable-next-line no-prototype-builtins -- the call that throws in draw.io when a key replaced it
    if (obj.hasOwnProperty(key)) checkLikeDrawio(obj[key]);
  }
}

/** The config of a `%%{init: …}%%` (or `initialize`) directive, JSON or JSON with `'` quotes; `null` for another one. */
function directiveConfig(directive: string): unknown {
  const colon = directive.indexOf(':');
  const name = colon < 0 ? '' : directive.slice(0, colon).trim();
  if (name !== 'init' && name !== 'initialize') return null;
  const json = directive.slice(colon + 1).trim();
  try {
    return JSON.parse(json);
  } catch {
    try {
      return JSON.parse(json.replace(/'/g, '"'));
    } catch {
      return null;
    }
  }
}

/**
 * The config draw.io's Mermaid converter reads from a source (draw.io 32.6.1): of the cleaned and trimmed source, the
 * `config` of a frontmatter at its very start (up to the next `---`, wherever it is; a frontmatter draw.io cannot read
 * counts as none), then the `%%{init: …}%%` directives right after it, merged over it. Nothing else in the source
 * counts (a frontmatter after a `%%` comment, a directive further down, a label). `flowchart-elk` selects `elk` when
 * nothing else does. Linear in the length of the source; a config too deeply nested to merge, which draw.io can not
 * convert either, ends the reading.
 */
function mermaidConfig(text: string): Config {
  const t = cleaned(text).trim();
  const config: Config = {};
  let at = 0;
  if (t.startsWith('---')) {
    at = 3;
    if (t[at] === '\r') at++;
    if (t[at] === '\n') at++;
    const end = t.indexOf('---', at);
    let fm: Config | null = null;
    try {
      fm = readFrontmatter(t.slice(at, end < 0 ? t.length : end)).object;
    } catch {
      // draw.io ignores a frontmatter it can not read.
    }
    at = end < 0 ? t.length : end + 3;
    try {
      if (fm?.config) merge(config, fm.config as Config);
    } catch {
      return config;
    }
  }
  try {
    for (;;) {
      while (at < t.length && ' \t\r\n'.includes(t[at]!)) at++;
      if (!t.startsWith('%%{', at)) break;
      const end = t.indexOf('}%%', at + 3);
      const directive = directiveConfig(t.slice(at + 3, end < 0 ? t.length : end));
      at = end < 0 ? t.length : end + 3;
      if (directive) merge(config, directive as Config);
    }
  } catch {
    return config;
  }
  if (config.layout == null && converterKeyword(text) === 'flowchart-elk') config.layout = 'elk';
  return config;
}

/** `config.flowchart.defaultRenderer`, read as draw.io reads it (any `flowchart` value that is not null). */
function defaultRenderer(config: Config): unknown {
  const flowchart = config.flowchart as { readonly defaultRenderer?: unknown } | null | undefined;
  return flowchart != null ? flowchart.defaultRenderer : undefined;
}

/**
 * The layout a Mermaid source selects itself, as draw.io reads it ({@link mermaidConfig}), or `null`: `config.layout`,
 * else `config.flowchart.defaultRenderer`. Values are as written (draw.io compares them case-sensitively).
 */
export function mermaidLayout(text: string): string | null {
  const config = mermaidConfig(text);
  if (typeof config.layout === 'string') return config.layout;
  const renderer = defaultRenderer(config);
  return typeof renderer === 'string' ? renderer : null;
}

/** The `layout` values draw.io's Mermaid converter lays out with ELK (its `getLayoutAlgorithm`, draw.io 32.6.1). */
const ELK_LAYOUTS: ReadonlySet<string> = new Set(['elk', 'elk.stress', 'elk.force', 'elk.mrtree', 'elk.sporeOverlap', 'elk.box', 'elk.rectpacking']);

/**
 * Whether draw.io's Mermaid converter lays the source out with ELK, as its `getLayoutAlgorithm` decides: a
 * `config.layout` it knows as an ELK layout (`elk`, `elk.mrtree`, `elk.stress`, …), else the `flowchart.defaultRenderer:
 * elk` of older Mermaid.
 */
export function selectsElkLayout(text: string): boolean {
  const config = mermaidConfig(text);
  if (typeof config.layout === 'string' && ELK_LAYOUTS.has(config.layout)) return true;
  return defaultRenderer(config) === 'elk';
}

/** The line of `text` at `from`: as written, cleaned and trimmed, and where the next line starts. */
function lineAt(text: string, from: number): { raw: string; text: string; end: number } {
  const nl = text.indexOf('\n', from);
  const raw = text.slice(from, nl < 0 ? text.length : nl);
  return { raw, text: cleaned(raw).trim(), end: nl < 0 ? text.length : nl + 1 };
}

/**
 * The frontmatter draw.io's Mermaid converter skips when it looks for the diagram type: after blank lines, `%%`
 * comments and `%%{…}%%` directives (also over several lines), a line `---` up to the next line `---`. Offsets into
 * `text` (where its first line, its body, its closing line and the line after it start), or `null` without one.
 */
function frontmatter(text: string): { open: number; body: number; close: number; end: number } | null {
  let at = 0;
  while (at < text.length) {
    let line = lineAt(text, at);
    if (line.text.startsWith('%%{')) while (!line.raw.includes('}%%') && line.end < text.length) line = lineAt(text, line.end);
    else if (line.text !== '' && !line.text.startsWith('%%')) break;
    at = line.end;
  }
  const open = lineAt(text, at);
  if (at >= text.length || open.text !== '---') return null;
  for (let close = open.end; close < text.length;) {
    const line = lineAt(text, close);
    if (line.text === '---') return { open: at, body: open.end, close, end: line.end };
    close = line.end;
  }
  return null;
}

/**
 * The frontmatter body with `layout: elk` in its root `config` (the last one, as draw.io reads it): a line under a
 * `config:` block, a key in an inline JSON `config: {…}`, or a new `config:` block at the end (which also replaces a
 * `config` draw.io cannot read as an object).
 */
function bodyWithElk(body: string, eol: string): string {
  const { config } = readFrontmatter(body);
  if (config && config.value === '')
    return `${body.slice(0, config.end)}${' '.repeat(config.child ?? config.indent + 2)}layout: elk${eol}${body.slice(config.end)}`;
  const inline = config?.value.startsWith('{') ? yamlValue(config.value) : null;
  if (config && isConfig(inline)) {
    const line = body.slice(config.start, config.end);
    const lineEnd = line.endsWith('\r\n') ? '\r\n' : line.endsWith('\n') ? '\n' : '';
    return `${body.slice(0, config.start)}${' '.repeat(config.indent)}config: ${JSON.stringify({ ...inline, layout: 'elk' })}${lineEnd}${body.slice(config.end)}`;
  }
  return `${body}config:${eol}  layout: elk${eol}`;
}

/**
 * The Mermaid source with the ELK layout selected (`config: layout: elk` in its frontmatter), as drawio-mcp's
 * `postLayout: "elk"` does for Mermaid. draw.io's Mermaid converter (`mxMermaidToDrawio.parseText`, draw.io 32) reads
 * `config.layout` and lays the flowchart out with ELK while it converts; draw.io 31 ran its `applyMermaidElkPostPass`
 * after the conversion for the same selector. A source whose config has a `layout` (whatever its value) or selects a
 * layout itself ({@link mermaidLayout}) stays as it is, and so does one whose frontmatter it can not read.
 *
 * draw.io's parser reads a frontmatter only at the start of the trimmed source and only up to the first `---` in it,
 * and skips exactly one frontmatter block when it looks for the diagram type, so the source never gets a second block:
 * the key goes into what draw.io reads of a frontmatter after blank lines, and one after `%%` comments or directives
 * (which draw.io would not read as config) moves above them. The rest of the source stays as written.
 */
export function withElkLayout(text: string): string {
  const config = mermaidConfig(text);
  if (Object.hasOwn(config, 'layout') || typeof defaultRenderer(config) === 'string') return text;
  try {
    const fm = frontmatter(text);
    const nl = text.indexOf('\n', fm?.open ?? 0);
    const eol = nl > 0 && text[nl - 1] === '\r' ? '\r\n' : '\n';
    if (!fm) return `---${eol}config:${eol}  layout: elk${eol}---${eol}${text}`;
    // draw.io reads the body up to the first `---`, also one inside a line (`# ------`, `title: Q3---Q4`).
    const cut = text.indexOf('---', fm.body);
    const read = cut >= 0 && cut < fm.close ? text.lastIndexOf('\n', cut - 1) + 1 : fm.close;
    const lead = text.slice(0, fm.open);
    const block = text.slice(fm.open, fm.body).trimStart() + bodyWithElk(text.slice(fm.body, read), eol) + text.slice(read, fm.end);
    const rest = text.slice(fm.end);
    return cleaned(lead).trim() ? block + lead + rest : lead + block + rest;
  } catch {
    // A frontmatter too deeply nested to write back: draw.io can not read it either.
    return text;
  }
}
