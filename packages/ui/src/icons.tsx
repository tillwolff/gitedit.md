import { createElement, useId, type CSSProperties, type ReactElement } from 'react';

/**
 * Icon set from the design boards (24×24 viewBox, `fill="none" stroke="currentColor" stroke-linecap="round"
 * stroke-linejoin="round"`). Paths are verbatim from design-specs/*.md §7. Size and stroke width vary per use;
 * the defaults below are the most common ones. Icons are always `aria-hidden`; the control carries the label.
 *
 * About 20 of these are copied from or based on Lucide (https://lucide.dev, ISC, part MIT from Feather); their names and
 * Lucide's licence are in apps/desktop/build/ATTRIBUTION.txt, which ships with the app. Name new ones there too.
 */
interface IconDef {
  readonly body: string;
  readonly stroke?: number;
  /** Filled glyphs (more-horizontal, grip). */
  readonly fill?: boolean;
  readonly viewBox?: string;
  readonly dashed?: boolean;
  /** Intrinsic size for non-square glyphs (diagram arrows, grip); `size` then scales the height. */
  readonly width?: number;
  readonly height?: number;
}

const BASE_ICONS = {
  folder: { body: '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2h7.5A2.5 2.5 0 0 1 21 9.5v8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"/>', stroke: 1.8 },
  'folder-dashed': {
    body: '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2h7.5A2.5 2.5 0 0 1 21 9.5v8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"/>',
    stroke: 1.8,
    dashed: true,
  },
  'folder-page': {
    body: '<path d="M15 2H9a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V7z"/><path d="M15 2v5h5"/><path d="M3 8v12a2 2 0 0 0 2 2h9"/>',
    stroke: 1.8,
  },
  page: { body: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>', stroke: 1.8 },
  'file-plus': {
    body: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M12 11v6"/><path d="M9 14h6"/>',
    stroke: 1.8,
  },
  home: { body: '<path d="M4 10.5 12 4l8 6.5V19a1 1 0 0 1-1 1h-4.5v-5h-5v5H5a1 1 0 0 1-1-1z"/>', stroke: 1.8 },
  image: { body: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="9" cy="10" r="1.75"/><path d="m21 16-4.5-4.5L7 20"/>', stroke: 1.8 },
  search: { body: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>', stroke: 1.9 },
  /** The agent / chat (AI chat boards). */
  chat: { body: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>', stroke: 1.75 },
  /** An AI tool connecting over MCP (AiMcpApprove board). */
  plug: { body: '<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>', stroke: 1.9 },
  activity: { body: '<path d="M3 12h4l3 8 4-16 3 8h4"/>', stroke: 1.9 },
  /** The cursor position chip (text cursor). */
  'text-cursor': { body: '<path d="M12 4v16"/><path d="M9 4h6"/><path d="M9 20h6"/>', stroke: 2 },
  /** A selection of shapes (dashed frame). */
  'select-dashed': { body: '<rect x="4" y="4" width="16" height="16" rx="2" stroke-dasharray="3 3"/>', stroke: 2 },
  /** A draw.io diagram file (two boxes and a connector). */
  diagram: {
    body: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><path d="M6.5 10v4a3 3 0 0 0 3 3H14"/>',
    stroke: 2,
  },
  /** Stop a running answer (filled square). */
  stop: { body: '<rect x="5" y="5" width="14" height="14" rx="2"/>', fill: true },
  /** Shorter (Agent on a selection). */
  'text-shorter': { body: '<path d="M4 7h16"/><path d="M4 12h10"/><path d="M4 17h6"/>', stroke: 1.9 },
  /** Clearer (Agent on a selection). */
  'check-circle-thin': { body: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>', stroke: 1.9 },
  /** Fix grammar (Agent on a selection). */
  'pen-line': { body: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>', stroke: 1.9 },
  funnel: { body: '<path d="M3 5h18l-7 8v6l-4 2v-8z"/>', stroke: 1.9 },
  'chevron-right': { body: '<path d="m9 6 6 6-6 6"/>', stroke: 2 },
  'chevron-down': { body: '<path d="m6 9 6 6 6-6"/>', stroke: 2 },
  'chevron-up': { body: '<path d="m7 15 5-5 5 5"/>', stroke: 2.4 },
  'chevrons-up-down': { body: '<path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/>', stroke: 2 },
  plus: { body: '<path d="M12 5v14"/><path d="M5 12h14"/>', stroke: 2 },
  minus: { body: '<path d="M5 12h14"/>', stroke: 2 },
  x: { body: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>', stroke: 2 },
  check: { body: '<path d="M20 6 9 17l-5-5"/>', stroke: 2.2 },
  'arrow-left': { body: '<path d="M19 12H5"/><path d="m11 18-6-6 6-6"/>', stroke: 1.9 },
  'arrow-right': { body: '<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>', stroke: 1.9 },
  'arrow-up': { body: '<path d="M12 19V5"/><path d="m5 12 7-7 7 7"/>', stroke: 2 },
  'arrow-down': { body: '<path d="M12 5v14"/><path d="m19 12-7 7-7-7"/>', stroke: 2 },
  eye: { body: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>', stroke: 1.75 },
  pencil: { body: '<path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>', stroke: 1.75 },
  history: { body: '<path d="M3 12a9 9 0 1 0 2.6-6.4L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>', stroke: 1.75 },
  'more-horizontal': { body: '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>', fill: true },
  grip: {
    body: '<circle cx="3.5" cy="3" r="1.3"/><circle cx="8.5" cy="3" r="1.3"/><circle cx="3.5" cy="8" r="1.3"/><circle cx="8.5" cy="8" r="1.3"/><circle cx="3.5" cy="13" r="1.3"/><circle cx="8.5" cy="13" r="1.3"/>',
    fill: true,
    viewBox: '0 0 12 16',
    width: 12,
    height: 16,
  },
  copy: { body: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>', stroke: 1.8 },
  code: { body: '<path d="m16 18 6-6-6-6"/><path d="m8 6-6 6 6 6"/>', stroke: 1.9 },
  link: { body: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>', stroke: 1.8 },
  trash: { body: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>', stroke: 1.8 },
  'git-branch': { body: '<path d="M6 3v12"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>', stroke: 2 },
  'git-compare': {
    body: '<circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M13 6h3a2 2 0 0 1 2 2v7"/><path d="M11 18H8a2 2 0 0 1-2-2V9"/>',
    stroke: 1.9,
  },
  'git-merge': { body: '<circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 21V9a9 9 0 0 0 9 9"/>', stroke: 1.9 },
  /** Git graph (status bar entry, FR-GIT-16). */
  'git-graph': {
    body: '<circle cx="5" cy="6" r="3"/><path d="M5 9v6"/><circle cx="5" cy="18" r="3"/><path d="M12 3v18"/><circle cx="19" cy="6" r="3"/><path d="M16 15.7A9 9 0 0 0 19 9"/>',
    stroke: 2,
  },
  /** "Beginning of history" (Git graph). */
  'git-commit': { body: '<circle cx="12" cy="12" r="3"/><path d="M12 3v6"/>', stroke: 2 },
  /** The demo repository (WebEditorDemo board). */
  flask: { body: '<path d="M9 3h6"/><path d="M10 3v6L4.5 18.5A1.7 1.7 0 0 0 6 21h12a1.7 1.7 0 0 0 1.5-2.5L14 9V3"/><path d="M7 15h10"/>', stroke: 1.9 },
  /** A local branch (Git graph). */
  monitor: { body: '<rect x="4" y="5" width="16" height="11" rx="1.5"/><path d="M2 19h20"/>', stroke: 2 },
  /** A remote branch (Git graph). */
  cloud: { body: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>', stroke: 2 },
  tag: {
    body: '<path d="M12.6 2.6A2 2 0 0 0 11.2 2H4a2 2 0 0 0-2 2v7.2a2 2 0 0 0 .6 1.4l8.7 8.7a2.4 2.4 0 0 0 3.4 0l6.6-6.6a2.4 2.4 0 0 0 0-3.4z"/><circle cx="7.5" cy="7.5" r="1"/>',
    stroke: 2,
  },
  refresh: {
    body: '<path d="M21 12a9 9 0 0 1-15.4 6.4L3 16"/><path d="M3 12a9 9 0 0 1 15.4-6.4L21 8"/><path d="M21 3v5h-5"/><path d="M3 21v-5h5"/>',
    stroke: 2,
  },
  lock: { body: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>', stroke: 2 },
  'alert-triangle': {
    body: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
    stroke: 1.9,
  },
  'alert-circle': { body: '<circle cx="12" cy="12" r="9"/><path d="M12 7v6"/><path d="M12 16.5h.01"/>', stroke: 1.9 },
  info: { body: '<circle cx="12" cy="12" r="9"/><path d="M12 16v-5"/><path d="M12 8h.01"/>', stroke: 1.9 },
  /** An error (Problems panel, status-bar problem count; FR-CHECK-04/05). */
  'x-circle': { body: '<circle cx="12" cy="12" r="9"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>', stroke: 2.2 },
  /** "No problems" after a run (status bar, FR-CHECK-04). */
  'check-circle': { body: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>', stroke: 2 },
  /** "Run checks" (status bar, Problems panel, FR-CHECK-01). */
  'list-checks': { body: '<path d="m3 7 2 2 4-4"/><path d="m3 17 2 2 4-4"/><path d="M13 6h8"/><path d="M13 12h8"/><path d="M13 18h8"/>', stroke: 2 },
  /** "Autofix" (Problems panel, FR-CHECK-09). */
  wand: {
    body: '<path d="m3 21 9-9"/><path d="M15 4V2"/><path d="M15 16v-2"/><path d="M8 9h2"/><path d="M20 9h2"/><path d="M17.8 11.8 19 13"/><path d="M17.8 6.2 19 5"/><path d="M12.2 6.2 11 5"/><path d="M15 9h.01"/>',
    stroke: 2,
  },
  /** Several pages ("All pages" in the Run checks menu). */
  files: { body: '<path d="M8 3h8l4 4v10a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/><path d="M4 7v12a2 2 0 0 0 2 2h10"/>', stroke: 1.9 },
  swap: { body: '<path d="m7 4-4 4 4 4"/><path d="M3 8h13"/><path d="m17 20 4-4-4-4"/><path d="M21 16H8"/>', stroke: 2 },
  /** "Settings" (the page tree's repository menu, PageTree board). */
  settings: {
    body: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
    stroke: 1.9,
  },
  /** "Close repository" (the page tree's repository menu, PageTree board). */
  'log-out': { body: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>', stroke: 1.9 },
  list: { body: '<path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/>', stroke: 2 },
  'list-tree': {
    body: '<path d="M21 12h-8"/><path d="M21 6H8"/><path d="M21 18h-8"/><path d="M3 6v4c0 1.1.9 2 2 2h3"/><path d="M3 10v6c0 1.1.9 2 2 2h3"/>',
    stroke: 2,
  },
  'list-bullets': {
    body: '<path d="M9 6h11"/><path d="M9 12h11"/><path d="M9 18h11"/><circle cx="4.5" cy="6" r="1"/><circle cx="4.5" cy="12" r="1"/><circle cx="4.5" cy="18" r="1"/>',
    stroke: 2,
  },
  'checkbox-checked': { body: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="m8 12 3 3 5-6"/>', stroke: 2 },
  quote: { body: '<path d="M7 7h4v5c0 3-2 5-4 5"/><path d="M15 7h4v5c0 3-2 5-4 5"/>', stroke: 2 },
  table: { body: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18"/><path d="M3 15h18"/><path d="M10 4v16"/>', stroke: 2 },
  flow: {
    body: '<rect x="3" y="3" width="7" height="6" rx="1.5"/><rect x="14" y="15" width="7" height="6" rx="1.5"/><path d="M6.5 9v7a2 2 0 0 0 2 2H14"/>',
    stroke: 2,
  },
  sigma: { body: '<path d="M18 5H6l6 7-6 7h12"/>', stroke: 2 },
  shapes: {
    body: '<rect x="3" y="3" width="8" height="8" rx="1.5"/><circle cx="17" cy="7" r="4"/><path d="M7 14l4 7H3z"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    stroke: 2,
  },
  split: { body: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/>', stroke: 1.8 },
  'fit-corners': {
    body: '<path d="M3 8V5a2 2 0 0 1 2-2h3"/><path d="M16 3h3a2 2 0 0 1 2 2v3"/><path d="M21 16v3a2 2 0 0 1-2 2h-3"/><path d="M8 21H5a2 2 0 0 1-2-2v-3"/>',
    stroke: 1.9,
  },
  maximize: { body: '<path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="m21 3-7 7"/><path d="m3 21 7-7"/>', stroke: 1.9 },
  undo: { body: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>', stroke: 2 },
  redo: { body: '<path d="m15 14 5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/>', stroke: 2 },
  download: { body: '<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/>', stroke: 1.8 },
  // Lucide `printer` (ISC): the page menu's "Print…" (FR-MD-13).
  printer: {
    body: '<path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><path d="M6 9V3a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v6"/><rect x="6" y="14" width="12" height="8" rx="1"/>',
    stroke: 1.8,
  },
  upload: { body: '<path d="M12 16V4"/><path d="m7 9 5-5 5 5"/><path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>', stroke: 1.8 },
  // AI providers in the model picker (D-42): marks for the providers that offer the same model, filled like the Git mark.
  // Anthropic: simple-icons (CC0 data); GitHub Copilot: Primer Octicons `copilot-24` in the version simple-icons
  // publishes (`githubcopilot`, MIT; notice in apps/desktop/build/ATTRIBUTION.txt). OpenAI's mark is not offered for
  // reuse, so Codex gets a terminal glyph in the board style.
  'brand-anthropic': {
    body: '<path d="M17.3041 3.541h-3.6718l6.696 16.918H24Zm-10.6082 0L0 20.459h3.7442l1.3693-3.5527h7.0052l1.3693 3.5528h3.7442L10.5363 3.5409Zm-.3712 10.2232 2.2914-5.9456 2.2914 5.9456Z"/>',
    fill: true,
  },
  'brand-copilot': {
    body: '<path d="M23.922 16.997C23.061 18.492 18.063 22.02 12 22.02 5.937 22.02.939 18.492.078 16.997A.641.641 0 0 1 0 16.741v-2.869a.883.883 0 0 1 .053-.22c.372-.935 1.347-2.292 2.605-2.656.167-.429.414-1.055.644-1.517a10.098 10.098 0 0 1-.052-1.086c0-1.331.282-2.499 1.132-3.368.397-.406.89-.717 1.474-.952C7.255 2.937 9.248 1.98 11.978 1.98c2.731 0 4.767.957 6.166 2.093.584.235 1.077.546 1.474.952.85.869 1.132 2.037 1.132 3.368 0 .368-.014.733-.052 1.086.23.462.477 1.088.644 1.517 1.258.364 2.233 1.721 2.605 2.656a.841.841 0 0 1 .053.22v2.869a.641.641 0 0 1-.078.256Zm-11.75-5.992h-.344a4.359 4.359 0 0 1-.355.508c-.77.947-1.918 1.492-3.508 1.492-1.725 0-2.989-.359-3.782-1.259a2.137 2.137 0 0 1-.085-.104L4 11.746v6.585c1.435.779 4.514 2.179 8 2.179 3.486 0 6.565-1.4 8-2.179v-6.585l-.098-.104s-.033.045-.085.104c-.793.9-2.057 1.259-3.782 1.259-1.59 0-2.738-.545-3.508-1.492a4.359 4.359 0 0 1-.355-.508Zm2.328 3.25c.549 0 1 .451 1 1v2c0 .549-.451 1-1 1-.549 0-1-.451-1-1v-2c0-.549.451-1 1-1Zm-5 0c.549 0 1 .451 1 1v2c0 .549-.451 1-1 1-.549 0-1-.451-1-1v-2c0-.549.451-1 1-1Zm3.313-6.185c.136 1.057.403 1.913.878 2.497.442.544 1.134.938 2.344.938 1.573 0 2.292-.337 2.657-.751.384-.435.558-1.15.558-2.361 0-1.14-.243-1.847-.705-2.319-.477-.488-1.319-.862-2.824-1.025-1.487-.161-2.192.138-2.533.529-.269.307-.437.808-.438 1.578v.021c0 .265.021.562.063.893Zm-1.626 0c.042-.331.063-.628.063-.894v-.02c-.001-.77-.169-1.271-.438-1.578-.341-.391-1.046-.69-2.533-.529-1.505.163-2.347.537-2.824 1.025-.462.472-.705 1.179-.705 2.319 0 1.211.175 1.926.558 2.361.365.414 1.084.751 2.657.751 1.21 0 1.902-.394 2.344-.938.475-.584.742-1.44.878-2.497Z"/>',
    fill: true,
  },
  terminal: { body: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="m7.5 9.5 3 2.5-3 2.5"/><path d="M12.5 15h4"/>', stroke: 1.9 },
  key: { body: '<circle cx="8" cy="15" r="4"/><path d="m10.8 12.2 8.7-8.7"/><path d="m17 6 2.5 2.5"/><path d="m14.5 8.5 2 2"/>', stroke: 1.8 },
  repo: { body: '<path d="M5 19V5a2 2 0 0 1 2-2h12v14H7a2 2 0 0 0-2 2z"/><path d="M5 19a2 2 0 0 0 2 2h12v-4"/>', stroke: 1.8 },
  hash: { body: '<path d="M5 9h14"/><path d="M4 15h14"/><path d="M10 3 8 21"/><path d="M16 3l-2 18"/>', stroke: 1.8 },
  /** Edit slash menu "Divider" (wider than `minus`). */
  divider: { body: '<path d="M3 12h18"/>', stroke: 2 },
  /** PipelineDiagram arrows (Mermaid look; render owns the real diagram). */
  'arrow-short': { body: '<path d="M3 6h21"/><path d="M20 2l4 4-4 4"/>', stroke: 1.5, viewBox: '0 0 28 12', width: 28, height: 12 },
  'arrow-long': { body: '<path d="M3 6h37"/><path d="M36 2l4 4-4 4"/>', stroke: 1.5, viewBox: '0 0 44 12', width: 44, height: 12 },
  'arrow-down-dashed': {
    body: '<path d="M6 2v27" stroke-dasharray="3 3"/><path d="M2.5 26 6 30l3.5-4"/>',
    stroke: 1.5,
    viewBox: '0 0 12 34',
    width: 12,
    height: 34,
  },
} satisfies Record<string, IconDef>;

/**
 * Names the specs use for the same glyph (`file` in QuickOpen, `dots-horizontal` in Edit, `refresh-cw` in Branch,
 * `warning-triangle` in Main, `close` in Source, `asset-folder` / `asset` in PageTree). They resolve to the same paths.
 */
const ALIASES = {
  file: 'page',
  'dots-horizontal': 'more-horizontal',
  'refresh-cw': 'refresh',
  sync: 'refresh',
  'warning-triangle': 'alert-triangle',
  warning: 'alert-triangle',
  close: 'x',
  'asset-folder': 'folder-dashed',
  asset: 'image',
  'folder-stacked': 'folder-page',
  book: 'repo',
  'dots-grip': 'grip',
} as const satisfies Record<string, keyof typeof BASE_ICONS>;

export const ICONS: { readonly [K in keyof typeof BASE_ICONS | keyof typeof ALIASES]: IconDef } = {
  ...BASE_ICONS,
  ...(Object.fromEntries(Object.entries(ALIASES).map(([alias, target]) => [alias, BASE_ICONS[target]])) as Record<keyof typeof ALIASES, IconDef>),
};

export type IconName = keyof typeof ICONS;

/** Every icon name, base names first (gallery, tests). */
export const ICON_NAMES = Object.keys(BASE_ICONS) as (keyof typeof BASE_ICONS)[];
export const ICON_ALIASES: Readonly<Record<string, string>> = ALIASES;

export interface IconProps {
  readonly name: IconName;
  /** Rendered height in px (and width for square glyphs). Default 16. */
  readonly size?: number;
  /** Overrides the default stroke width of the glyph (boards vary it per use, e.g. plus 2 / 2.2 / 2.4). */
  readonly strokeWidth?: number;
  readonly style?: CSSProperties;
  readonly className?: string;
  /**
   * Accessible name. Icons are decorative (`aria-hidden`) by default because the control carries the label; pass a
   * label only for an icon that conveys meaning on its own (then it gets `role="img"`).
   */
  readonly label?: string;
}

/** One SVG icon from {@link ICONS} (24×24 viewBox, round caps and joins, `currentColor`). */
export function Icon({ name, size = 16, strokeWidth, style, className, label }: IconProps) {
  const def: IconDef = ICONS[name];
  const width = def.width && def.height ? (size * def.width) / def.height : size;
  return (
    <svg
      width={width}
      height={size}
      viewBox={def.viewBox ?? '0 0 24 24'}
      fill={def.fill ? 'currentColor' : 'none'}
      stroke={def.fill ? undefined : 'currentColor'}
      strokeWidth={def.fill ? undefined : (strokeWidth ?? def.stroke ?? 2)}
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeDasharray={def.dashed ? '2.5 2.5' : undefined}
      aria-hidden={label ? undefined : 'true'}
      role={label ? 'img' : undefined}
      aria-label={label}
      focusable="false"
      data-icon={name}
      style={{ flexShrink: 0, ...style }}
      className={className}
    >
      {toElements(def.body)}
    </svg>
  );
}

const elementCache = new Map<string, ReactElement[]>();

/** Parses the static icon markup into React elements (no innerHTML: Trusted Types are enforced in production). */
function toElements(body: string): ReactElement[] {
  const cached = elementCache.get(body);
  if (cached) return cached;
  const out: ReactElement[] = [];
  const tag = /<(\w+)\s([^>]*?)\/>/g;
  let i = 0;
  for (let m = tag.exec(body); m; m = tag.exec(body)) {
    const props: Record<string, string | number> = { key: i++ };
    for (const a of m[2]!.matchAll(/([\w-]+)="([^"]*)"/g)) props[a[1]!.replace(/-([a-z])/g, (_x, c: string) => c.toUpperCase())] = a[2]!;
    out.push(createElement(m[1]!, props));
  }
  elementCache.set(body, out);
  return out;
}

/**
 * The GitEdit.md mark (logo proposal 18, "Page tile"): a rounded page with a folded corner and ".md" (Geist 700) cut
 * out of it, so the text shows whatever is behind the mark. 24 × 24 viewBox, one path, filled with the ink colour.
 */
export const MARK_PATH =
  'M7 1.5L15.5 1.5L15.5 6C15.5 7.105 16.395 8 17.5 8L22.5 8L22.5 17C22.5 20.038 20.038 22.5 17 22.5L7 22.5C3.962 22.5 1.5 20.038 1.5 17L1.5 7C1.5 3.962 3.962 1.5 7 1.5ZM15.918 17.508Q16.422 17.508 16.814 17.293Q17.205 17.078 17.403 16.691L17.43 17.4L18.725 17.4L18.725 11.01L17.375 11.01L17.375 13.264Q17.182 12.889 16.808 12.679Q16.433 12.468 15.918 12.468Q15.319 12.468 14.873 12.777Q14.426 13.085 14.183 13.652Q13.94 14.218 13.94 14.988Q13.94 15.758 14.181 16.325Q14.421 16.891 14.865 17.199Q15.308 17.508 15.918 17.508ZM6.599 17.4L7.949 17.4L7.949 14.693Q7.949 14.329 8.043 14.069Q8.137 13.809 8.308 13.674Q8.48 13.539 8.727 13.539Q9.123 13.539 9.283 13.834Q9.443 14.129 9.443 14.693L9.443 17.4L10.664 17.4L10.664 14.693Q10.664 14.326 10.756 14.067Q10.847 13.809 11.019 13.674Q11.191 13.539 11.438 13.539Q11.819 13.539 11.993 13.822Q12.167 14.104 12.167 14.671L12.167 17.4L13.517 17.4L13.517 14.299Q13.517 13.701 13.318 13.293Q13.119 12.886 12.757 12.677Q12.395 12.468 11.899 12.468Q11.53 12.468 11.232 12.618Q10.934 12.769 10.732 13.058Q10.612 13.23 10.534 13.45Q10.405 13.07 10.136 12.818Q9.764 12.468 9.159 12.468Q8.815 12.468 8.526 12.612Q8.237 12.756 8.035 13.026Q7.923 13.175 7.845 13.359L7.816 12.576L6.599 12.576ZM17 1.5L22.5 7L17 7ZM16.363 16.469Q15.895 16.469 15.613 16.065Q15.332 15.661 15.332 14.988Q15.332 14.3 15.611 13.903Q15.89 13.507 16.363 13.507Q16.689 13.507 16.914 13.672Q17.139 13.838 17.257 14.166Q17.375 14.495 17.375 14.988Q17.375 15.474 17.257 15.804Q17.139 16.135 16.914 16.302Q16.689 16.469 16.363 16.469ZM4.716 17.4L6.181 17.4L6.181 16.021L4.716 16.021Z';

/** The bare mark in `color` (the current text colour by default); below 32 px it stands without a tile. */
export function Mark({ size = 22, color = 'currentColor' }: { readonly size?: number; readonly color?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" style={{ flexShrink: 0 }}>
      <path fill={color} d={MARK_PATH} />
    </svg>
  );
}

/** Logo lockup (Logo board): the mark and "GitEdit.md" at 2/3 of the mark's size, Geist 700, centred on the mark. */
export function Logo({
  size = 30,
  label = 'GitEdit.md',
  color = 'var(--ge-ink)',
}: {
  readonly size?: number;
  readonly label?: string;
  /** Ink colour; defaults to the theme ink (`#0A0A0A` on light, `#FAFAFA` on dark). */
  readonly color?: string;
}) {
  return (
    <div role="img" aria-label={label} style={{ display: 'flex', alignItems: 'center', gap: Math.round(size * 0.25), color }}>
      <Mark size={size} />
      <span
        aria-hidden="true"
        style={{
          fontFamily: 'var(--ge-font-sans)',
          fontSize: `${((size * 2) / 3).toFixed(1)}px`,
          fontWeight: 700,
          lineHeight: 1,
          letterSpacing: 'var(--ge-tracking-logo)',
          whiteSpace: 'nowrap',
        }}
      >
        GitEdit.md
      </span>
    </div>
  );
}

/** What fills the mark's cut-outs on the app icon: the fold line and a box behind ".md" (`CUT_FILL_PATH` in build/icons.mjs). */
const CUT_FILL_PATH = 'M15.4 1.5L17.1 1.5L17.1 6.9L22.5 6.9L22.5 8.1L15.4 8.1ZM4.6 10.9L18.9 10.9L18.9 17.6L4.6 17.6Z';
/** The page's outline, the first contour of {@link MARK_PATH}. */
const PAGE_OUTLINE_PATH = MARK_PATH.slice(0, MARK_PATH.indexOf('Z') + 1);
/** "BETA" as outlines, the same as `BETA_TEXT_PATH` in build/icons.mjs. */
const BETA_TEXT_PATH =
  'M7.24 21.55V19.065H8.207Q8.669 19.065 8.914 19.227Q9.158 19.389 9.158 19.74Q9.158 19.895 9.096 20.009Q9.033 20.123 8.912 20.189Q8.791 20.255 8.618 20.268L8.617 20.263Q8.931 20.282 9.097 20.442Q9.263 20.601 9.263 20.865Q9.263 21.211 9.02 21.381Q8.776 21.55 8.326 21.55ZM7.771 21.117H8.299Q8.491 21.117 8.608 21.039Q8.726 20.96 8.726 20.802Q8.726 20.644 8.609 20.562Q8.493 20.48 8.299 20.48H7.771ZM7.771 20.093H8.19Q8.388 20.093 8.504 20.017Q8.621 19.941 8.621 19.796Q8.621 19.642 8.507 19.57Q8.394 19.498 8.19 19.498H7.771ZM9.95 21.55V19.065H11.679V19.512H10.482V20.083H11.637V20.525H10.482V21.103H11.707V21.55ZM12.9 21.55V19.512H12.156V19.065H14.178V19.512H13.434V21.55ZM14.53 21.55 15.426 19.065H16.057L16.953 21.55H16.401L16.218 21.021H15.263L15.08 21.55ZM15.413 20.585H16.07L15.743 19.624Z';

/**
 * App icon (Logo board, D-51): the bare page in black on transparent, with ".md" and the fold line in white; `dark` is
 * the same inverted (the window icon on a dark Windows taskbar); `beta` adds GitEdit.md Beta's orange "BETA" banner
 * across the bottom of the page. The page fills the icon edge to edge (its outline's square, 1.5 to 22.5, is the viewBox,
 * `PAGE_BOX` in build/icons.mjs). The orange is the icon's own, not a UI colour.
 */
export function AppIcon({
  size = 64,
  beta = false,
  dark = false,
  label,
}: {
  readonly size?: number;
  readonly beta?: boolean;
  readonly dark?: boolean;
  readonly label?: string;
}) {
  const clip = `ge-app-icon-${useId().replace(/[^\w-]/g, '')}`;
  const page = dark ? '#FFFFFF' : '#0A0A0A';
  const cut = dark ? '#0A0A0A' : '#FFFFFF';
  return (
    <svg
      width={size}
      height={size}
      viewBox="1.5 1.5 21 21"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : 'true'}
      style={{ flexShrink: 0 }}
    >
      <path fill={cut} d={CUT_FILL_PATH} />
      <path fill={page} d={MARK_PATH} />
      {beta && (
        <>
          <clipPath id={clip}>
            <path d={PAGE_OUTLINE_PATH} />
          </clipPath>
          <rect y={18.2} width={24} height={5.8} fill="#E8590C" clipPath={`url(#${clip})`} />
          <path fill="#FFFFFF" d={BETA_TEXT_PATH} />
        </>
      )}
    </svg>
  );
}
