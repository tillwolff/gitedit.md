import type { Theme } from './types';

/**
 * Mermaid policy (FR-MD-04, IMPLEMENTATION 3.5, Q-30): pinned to **GitHub's version** (11.17.2 on 2026-09-29, read
 * from GitHub's `mermaidMarkdown` bundle; 12.0 changes default layout and look). A test asserts that the installed
 * package matches {@link MERMAID_VERSION}. Rendering happens in the sandbox iframe (`gitedit-render://`), the SVG
 * returns over a MessageChannel, goes through DOMPurify and into a shadow root, cached by hash of code + theme +
 * version.
 *
 * Config: GitHub's layout settings (`flowchart.diagramPadding`, `gantt/pie.useWidth`, `sequence.diagramMarginY`;
 * GitHub runs `securityLevel: 'antiscript'`, we run the stricter `'strict'`) combined with the board's monochrome
 * theme (PipelineDiagram.md §2.3): 1.5 px ink strokes, Geist labels 12.5/500, edge labels 10.5 `#595959` without label
 * boxes, node radius 8, dashed `-.->` (`3 3`). The theme follows light/dark; dark inverts (proposed in the spec).
 *
 * Open design question (flagged in the spec): the board shows a filled "Production" node without a `style` line in
 * the source. We do NOT auto-emphasize sink nodes; authors can add `style prod fill:#0A0A0A,color:#fff`.
 */
export const MERMAID_MAJOR = 11;
export const MERMAID_VERSION = '11.17.2';

export function mermaidThemeVariables(theme: Theme): Record<string, string> {
  const ink = theme === 'light' ? '#0A0A0A' : '#FAFAFA';
  const paper = theme === 'light' ? '#FFFFFF' : '#0A0A0A';
  const muted = theme === 'light' ? '#595959' : '#A3A3A3';
  const subtle = theme === 'light' ? '#F5F5F5' : '#1C1C1C';
  return {
    darkMode: theme === 'dark' ? 'true' : 'false',
    fontFamily: "'Geist Variable', Geist, system-ui, sans-serif",
    fontSize: '12.5px',
    primaryColor: paper,
    primaryTextColor: ink,
    primaryBorderColor: ink,
    lineColor: ink,
    secondaryColor: subtle,
    secondaryTextColor: ink,
    secondaryBorderColor: ink,
    tertiaryColor: paper,
    tertiaryTextColor: ink,
    tertiaryBorderColor: ink,
    background: paper,
    mainBkg: paper,
    nodeBorder: ink,
    nodeTextColor: ink,
    clusterBkg: subtle,
    clusterBorder: ink,
    titleColor: ink,
    edgeLabelBackground: paper,
    textColor: ink,
    labelTextColor: muted,
    // sequence diagrams
    actorBkg: paper,
    actorBorder: ink,
    actorTextColor: ink,
    actorLineColor: muted,
    signalColor: ink,
    signalTextColor: ink,
    labelBoxBkgColor: paper,
    labelBoxBorderColor: ink,
    noteBkgColor: subtle,
    noteBorderColor: ink,
    noteTextColor: ink,
    activationBkgColor: subtle,
    activationBorderColor: ink,
    sequenceNumberColor: paper,
  };
}

/** The `mermaid.initialize` config used inside the sandbox (never `securityLevel: 'loose'`). */
export function mermaidConfig(theme: Theme): Record<string, unknown> {
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    // `themeCSS` and the font families are written into the SVG's CSS as they are: a page's `%%{init}%%` or front
    // matter must not replace them (remote `url()`s, NFR-08; `purifySvg` drops those as well).
    secure: ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'maxEdges', 'htmlLabels', 'flowchart', 'themeCSS', 'fontFamily', 'altFontFamily'],
    maxTextSize: 50_000,
    maxEdges: 500,
    theme: 'base',
    themeVariables: mermaidThemeVariables(theme),
    darkMode: theme === 'dark',
    fontFamily: "'Geist Variable', Geist, system-ui, sans-serif",
    htmlLabels: false,
    deterministicIds: true,
    flowchart: { curve: 'basis', padding: 12, nodeSpacing: 28, rankSpacing: 28, htmlLabels: false, diagramPadding: 8, useMaxWidth: false },
    gantt: { useWidth: 1200 },
    pie: { useWidth: 1200 },
    sequence: { diagramMarginY: 40, useMaxWidth: false },
    themeCSS: mermaidThemeCss(theme),
  };
}

/** Extra CSS inside the SVG: edge label boxes off, 1.5 px strokes, dashed dotted links, rounded nodes (board). */
export function mermaidThemeCss(theme: Theme): string {
  const ink = theme === 'light' ? '#0A0A0A' : '#FAFAFA';
  const paper = theme === 'light' ? '#FFFFFF' : '#0A0A0A';
  const muted = theme === 'light' ? '#595959' : '#A3A3A3';
  return [
    '.node rect, .node polygon, .node circle, .node path { stroke-width: 1.5px; }',
    '.node rect { rx: 8px; ry: 8px; }',
    '.node polygon { stroke-linejoin: round; }',
    '.flowchart-link { stroke-width: 1.5px; }',
    '.edge-pattern-dotted { stroke-dasharray: 3 3 !important; }',
    // Open chevron arrowheads (board) instead of filled triangles.
    `marker .arrowMarkerPath { d: path("M 1.5 1.5 L 9 5 L 1.5 8.5"); fill: none !important; stroke: ${ink} !important; stroke-width: 1.5px !important; stroke-linecap: round; stroke-linejoin: round; stroke-dasharray: none !important; }`,
    `.edgeLabel, .edgeLabel p, .edgeLabel span, .edgeLabel text { fill: ${muted}; color: ${muted}; font-size: 10.5px; }`,
    // No visible label box: the box takes the paper colour so the edge does not run through the text.
    `.edgeLabel rect, .labelBkg { fill: ${paper} !important; stroke: none !important; opacity: 1; }`,
    `.edgeLabel .label, .edgeLabel p { background: ${paper}; }`,
    '.nodeLabel, .node .label text, .node text { font-size: 12.5px; font-weight: 500; }',
  ].join('\n');
}

/**
 * DOMPurify settings for Mermaid SVG, copied from GitHub's viewscreen renderer: the SVG + filter tag set plus the
 * HTML that `foreignObject` labels use, `style` (scoped by the shadow root), `transform-origin` and
 * `dominant-baseline`. Applied in the sandbox and again in the app realm (`render/dom`).
 */
export const MERMAID_SVG_ALLOWED_TAGS: readonly string[] = [
  ...'svg a altglyph altglyphdef altglyphitem animatecolor animatemotion animatetransform circle clippath defs desc ellipse filter font g glyph glyphref hkern image line lineargradient marker mask metadata mpath path pattern polygon polyline radialgradient rect stop style switch symbol text textpath title tref tspan view vkern'.split(
    ' ',
  ),
  ...'feBlend feColorMatrix feComponentTransfer feComposite feConvolveMatrix feDiffuseLighting feDisplacementMap feDistantLight feDropShadow feFlood feFuncA feFuncB feFuncG feFuncR feGaussianBlur feImage feMerge feMergeNode feMorphology feOffset fePointLight feSpecularLighting feSpotLight feTile feTurbulence'.split(
    ' ',
  ),
  ...'b blockquote br dd div dl dt em foreignObject h1 h2 h3 h4 h5 h6 hr i li ul ol p pre span strike strong table tbody td tfoot th thead tr'.split(' '),
];
export const MERMAID_SVG_ADD_ATTR: readonly string[] = ['transform-origin', 'dominant-baseline'];

/** Max diagram source accepted by the sandbox (characters). */
export const MERMAID_MAX_SOURCE = 50_000;

// ---------------------------------------------------------------------------------------------------------------------
// Sandbox protocol (MessageChannel between `render/dom` createMermaidHost and `render/sandbox`).

export const MERMAID_CONNECT = 'gitedit:mermaid-connect';

export type MermaidSandboxRequest =
  | { readonly id: number; readonly type: 'render'; readonly source: string; readonly theme: Theme }
  | { readonly id: number; readonly type: 'parse'; readonly source: string };

export interface MermaidSandboxError {
  /** 1-based line inside the diagram source. */
  readonly line: number;
  readonly column?: number;
  readonly message: string;
}

export type MermaidSandboxResponse =
  | { readonly type: 'ready'; readonly version: string }
  | { readonly id: number; readonly ok: true; readonly svg?: string; readonly width?: number; readonly height?: number; readonly ariaLabel?: string }
  | { readonly id: number; readonly ok: false; readonly error: MermaidSandboxError };

export function isMermaidSandboxRequest(v: unknown): v is MermaidSandboxRequest {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  if (typeof r['id'] !== 'number' || typeof r['source'] !== 'string') return false;
  if (r['type'] === 'parse') return true;
  return r['type'] === 'render' && (r['theme'] === 'light' || r['theme'] === 'dark');
}

export function isMermaidSandboxResponse(v: unknown): v is MermaidSandboxResponse {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  if (r['type'] === 'ready') return typeof r['version'] === 'string';
  if (typeof r['id'] !== 'number' || typeof r['ok'] !== 'boolean') return false;
  if (r['ok'] === true) return r['svg'] === undefined || typeof r['svg'] === 'string';
  const e = r['error'] as Record<string, unknown> | undefined;
  return typeof e === 'object' && e !== null && typeof e['line'] === 'number' && typeof e['message'] === 'string';
}

// ---------------------------------------------------------------------------------------------------------------------
// Error normalization (FR-MD-04: syntax errors inline with the line number).

const EOF_TOKENS = new Set(['1', 'EOF', '$end']);

/**
 * Normalizes Mermaid's error formats to `{ line, column, message }` (1-based, inside the diagram source):
 * - jison parsers (flowchart, sequence, class, state, ...): `err.hash = { line (0-based), loc, token, text, expected }`
 *   and a message "Parse error on line N: ... Expecting 'A', 'B', got 'C'",
 * - Langium parsers (pie, gitGraph, packet, info, architecture, radar, treemap): `MermaidParseError` with
 *   `result.parserErrors[].token.startLine/startColumn` / `result.lexerErrors[]`,
 * - `UnknownDiagramError` ("No diagram type detected"): line 1,
 * - anything else: the first line of the message, line 1.
 * Lines past the end of the source (errors at EOF) are clamped to the last non-empty line.
 */
export function normalizeMermaidError(err: unknown, source: string): MermaidSandboxError {
  const lines = source.split('\n');
  let lastLine = lines.length;
  while (lastLine > 1 && (lines[lastLine - 1] ?? '').trim() === '') lastLine--;
  const clamp = (n: number) => Math.min(Math.max(1, Math.floor(n)), Math.max(1, lastLine));
  const e = (typeof err === 'object' && err !== null ? err : {}) as Record<string, unknown>;
  const rawMessage = typeof e['message'] === 'string' ? (e['message'] as string) : String(err);

  const hash = e['hash'] as
    | { line?: number; text?: string; token?: string | number; expected?: string[]; loc?: { first_line?: number; first_column?: number; last_line?: number } }
    | undefined;
  if (hash && typeof hash === 'object') {
    const msgLine = /Parse error on line (\d+)/.exec(rawMessage)?.[1];
    const line = clamp(msgLine ? Number(msgLine) : typeof hash.line === 'number' ? hash.line + 1 : (hash.loc?.first_line ?? 1));
    const column = hash.loc && hash.loc.first_line === line && typeof hash.loc.first_column === 'number' ? hash.loc.first_column + 1 : undefined;
    const atEnd = EOF_TOKENS.has(String(hash.token)) || hash.text === '';
    const token = hash.text ?? String(hash.token ?? '');
    const got = atEnd ? 'Unexpected end of diagram' : token.trim() === '' ? 'Unexpected end of line' : `Unexpected ${quoteToken(token)}`;
    const expected = (hash.expected ?? []).map((x) => x.replace(/^'|'$/g, ''));
    const tail = expected.length > 0 && expected.length <= 4 ? `; expected ${joinOr(expected)}` : '';
    return column === undefined ? { line, message: `${got}${tail}.` } : { line, column, message: `${got}${tail}.` };
  }

  const result = e['result'] as
    | {
        parserErrors?: { message?: string; token?: { startLine?: number; startColumn?: number } }[];
        lexerErrors?: { message?: string; line?: number; column?: number }[];
      }
    | undefined;
  if (result && typeof result === 'object') {
    const lex = result.lexerErrors?.[0];
    if (lex) return withColumn(clamp(lex.line ?? 1), lex.column, cleanMessage(lex.message ?? rawMessage));
    const p = result.parserErrors?.[0];
    if (p) return withColumn(clamp(p.token?.startLine ?? 1), p.token?.startColumn, cleanMessage(p.message ?? rawMessage));
  }

  const langium = /line (\d+), column (\d+):\s*(.*)/s.exec(rawMessage);
  if (langium) return withColumn(clamp(Number(langium[1])), Number(langium[2]), cleanMessage(langium[3] ?? ''));

  if (e['name'] === 'UnknownDiagramError' || /No diagram type detected/.test(rawMessage)) {
    const first = (lines.find((l) => l.trim() !== '' && !l.trim().startsWith('%%')) ?? '').trim().split(/\s+/)[0] ?? '';
    return { line: 1, message: first ? `Unknown diagram type "${first}".` : 'The diagram is empty.' };
  }

  return { line: 1, message: cleanMessage(rawMessage) };
}

function withColumn(line: number, column: number | undefined, message: string): MermaidSandboxError {
  return typeof column === 'number' && Number.isFinite(column) ? { line, column, message } : { line, message };
}

function cleanMessage(m: string): string {
  const first = m
    .replace(/^Parsing failed:\s*/i, '')
    .replace(/^\s*Parse error on line \d+, column \d+:\s*/i, '')
    .split('\n')[0]!
    .trim();
  const s = first || 'Invalid diagram.';
  return /[.!?]$/.test(s) ? s : `${s}.`;
}

function quoteToken(t: string): string {
  return `"${t.replace(/\s+/g, ' ').slice(0, 40)}"`;
}

function joinOr(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Text description (NFR-11: `role="img"` + aria-label).

const TYPE_NAMES: Readonly<Record<string, string>> = {
  graph: 'Flowchart',
  flowchart: 'Flowchart',
  'flowchart-elk': 'Flowchart',
  sequencediagram: 'Sequence diagram',
  classdiagram: 'Class diagram',
  'classdiagram-v2': 'Class diagram',
  statediagram: 'State diagram',
  'statediagram-v2': 'State diagram',
  erdiagram: 'Entity relationship diagram',
  journey: 'User journey',
  gantt: 'Gantt chart',
  pie: 'Pie chart',
  quadrantchart: 'Quadrant chart',
  requirementdiagram: 'Requirement diagram',
  gitgraph: 'Git graph',
  mindmap: 'Mind map',
  timeline: 'Timeline',
  sankey: 'Sankey diagram',
  'sankey-beta': 'Sankey diagram',
  'xychart-beta': 'XY chart',
  xychart: 'XY chart',
  'block-beta': 'Block diagram',
  block: 'Block diagram',
  'packet-beta': 'Packet diagram',
  packet: 'Packet diagram',
  'architecture-beta': 'Architecture diagram',
  kanban: 'Kanban board',
  radar: 'Radar chart',
  treemap: 'Treemap',
  c4context: 'C4 diagram',
};

const NODE_RE =
  /([A-Za-z_][\w-]*)\s*(?:\[\[(.+?)\]\]|\[\((.+?)\)\]|\(\((.+?)\)\)|\(\[(.+?)\]\)|\[\/(.+?)\/\]|\[\\(.+?)\\\]|\{\{(.+?)\}\}|\[(.+?)\]|\((.+?)\)|\{(.+?)\}|>(.+?)\])/g;
const EDGE_RE =
  /^\s*([A-Za-z_][\w-]*)(?:\s*(?:\[\[.*?\]\]|\[.*?\]|\(.*?\)|\{.*?\}|>.*?\]))?\s*(-->|---|-\.->|-\.-|==>|===|--[ox]|<-->|~~~)\s*(?:\|([^|]*)\|\s*)?([A-Za-z_][\w-]*)/;

function cleanLabel(s: string): string {
  return s
    .replace(/^["'`]|["'`]$/g, '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/&/g, 'and')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * A short text description of a diagram: `accTitle`/`accDescr` when the author wrote them, otherwise the diagram type
 * and, for flowcharts, the path ("Flowchart: Merge to main, then Build and test, ... Pass leads to Production, fail
 * leads to Roll back.").
 */
export function describeMermaid(source: string): string {
  const lines = source.split('\n').map((l) => l.trim());
  const accTitle = lines.find((l) => /^accTitle\s*:/.test(l))?.replace(/^accTitle\s*:\s*/, '');
  const accDescr = lines.find((l) => /^accDescr\s*:/.test(l))?.replace(/^accDescr\s*:\s*/, '');
  if (accTitle || accDescr) return [accTitle, accDescr].filter(Boolean).join('. ');
  const header = lines.find((l) => l !== '' && !l.startsWith('%%')) ?? '';
  const type = header.split(/[\s;]/)[0]?.toLowerCase() ?? '';
  const name = TYPE_NAMES[type] ?? 'Diagram';
  if (name !== 'Flowchart') return `${name}.`;

  const labels = new Map<string, string>();
  const body = lines.filter((l) => l !== header && !l.startsWith('%%') && !/^(style|classDef|class|linkStyle|click|subgraph|end)\b/.test(l));
  for (const l of body)
    for (const m of l.matchAll(NODE_RE)) {
      const id = m[1]!;
      const text = m.slice(2).find((x) => x !== undefined);
      if (text !== undefined && !labels.has(id)) labels.set(id, cleanLabel(text));
    }
  const edges: { from: string; to: string; label: string }[] = [];
  for (const l of body) {
    for (const part of l.split(';')) {
      // Chains (`a --> b --> c`) are split into consecutive pairs.
      let rest = part;
      for (let guard = 0; guard < 50; guard++) {
        const m = EDGE_RE.exec(rest);
        if (!m) break;
        const to = m[4]!;
        edges.push({ from: m[1]!, to, label: cleanLabel(m[3] ?? '') });
        rest = rest.slice(m.index + m[0].length - to.length);
      }
    }
  }
  const label = (id: string) => labels.get(id) ?? id;
  if (edges.length === 0) return labels.size > 0 ? `Flowchart: ${[...labels.values()].join(', ')}.` : 'Flowchart.';

  type Edge = (typeof edges)[number];
  const out = new Map<string, Edge[]>();
  for (const e of edges) out.set(e.from, [...(out.get(e.from) ?? []), e]);
  const targets = new Set(edges.map((e) => e.to));
  const start = edges.find((e) => !targets.has(e.from))?.from ?? edges[0]!.from;
  const covered = new Set<Edge>();
  const chain = [start];
  let cur = start;
  for (;;) {
    const next = out.get(cur);
    const only = next?.length === 1 ? next[0]! : undefined;
    if (!only || only.label !== '' || chain.includes(only.to)) break;
    covered.add(only);
    cur = only.to;
    chain.push(cur);
  }
  const sentences = [`Flowchart: ${chain.map(label).join(', then ')}.`];
  const branch = (out.get(cur) ?? []).filter((e) => !covered.has(e));
  if (branch.length > 0) {
    const sentence = branch
      .map((e) => {
        covered.add(e);
        return `${e.label || label(cur)} leads to ${label(e.to)}`;
      })
      .join(', ');
    sentences.push(sentence.charAt(0).toUpperCase() + sentence.slice(1) + '.');
  }
  for (const e of edges) {
    if (covered.has(e)) continue;
    sentences.push(`${label(e.from)} leads to ${label(e.to)}${e.label ? ` (${e.label})` : ''}.`);
  }
  return sentences.join(' ');
}
