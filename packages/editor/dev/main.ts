/* oxlint-disable import/no-unassigned-import -- the harness loads the UI tokens, fonts and KaTeX CSS for their side effects */
import '../../ui/src/tokens.css';
import '../../ui/src/fonts.css';
import katex from '../../render/node_modules/katex/dist/katex.mjs';
import '../../render/node_modules/katex/dist/katex.min.css';
import { createCanonicalDocument, DEFAULT_REPO_STYLE } from '@gitedit/md-bridge';
import { decode } from '@gitedit/text';
import { createEditor, type EditorEvent, type EditorHost, type EditorMode, type EditorProblem } from '../src/index';

/**
 * Editor dev harness (Playwright: e2e/editor.spec.ts, e2e/problems.spec.ts). `?page=big` loads a generated
 * ~1,000-line page (NFR-03 benchmark), `?mode=source` starts in Source mode, `?problems=demo` shows Checks problems
 * (the Problems board's examples on the deploy page, 500 problems on the big page), `?agent=1` (the app's Agent button on
 * the selection toolbar). `window.gitEditHarness` exposes
 * the controller, the document, the demo problems and the problem events.
 */

const DEPLOY = `---
title: Deploy to production
description: Ship a release from main to production.
owner: "@platform-team"
status: published
last_reviewed: 2026-09-12
tags: [deploy, operations]
---

# Deploy to production

This guide walks through shipping a release of the platform, from a
merged pull request to production. It takes about 20 minutes and
needs the \`deployer\` role.

> [!WARNING]
> Deploys are frozen on Fridays after 14:00 UTC. Use the
> [hotfix process](../runbooks/incident-response.md) instead.

## Pipeline

Every tag runs through the same pipeline. Staging must pass the smoke
tests before production is updated.

\`\`\`mermaid
flowchart LR
  merge[Merge to main] --> build[Build & test]
  build --> staging[Deploy staging]
  staging --> smoke{Smoke tests}
  smoke -->|pass| prod[Production]
  smoke -.->|fail| rollback[Roll back]
\`\`\`

## Deploy steps

1. Tag the release from \`main\` and push the tag:

   \`\`\`bash
   git tag -a v2.14.0 -m "Release 2.14.0"
   git push origin v2.14.0
   \`\`\`
2. Watch the **deploy-staging** job in CI. It takes about 8 minutes.
3. Run the smoke tests against staging.

!!! tip "Faster rollbacks"
    Keep the previous image tag in the release notes.

## Environments

| Environment | URL                 | Approval |
| ----------- | ------------------- | -------- |
| Staging     | staging.example.com | none     |
| Production  | www.example.com     | on-call  |

### Staging

The error budget is $e = 1 - a$ per month.

### Production

$$
a = \\frac{\\text{good minutes}}{\\text{all minutes}}
$$

## Roll back

- [ ] Find the previous tag
- [x] Announce the rollback
`;

function bigPage(): string {
  const parts: string[] = [];
  for (let i = 0; parts.join('\n').split('\n').length < 1000; i++) {
    parts.push(
      `## Section ${i + 1}`,
      '',
      `This is paragraph ${i + 1} with *emphasis*, **strong text**, \`code\` and a [link](./page-${i}.md). It wraps`,
      'over two lines like real documentation does, with enough words to be realistic.',
      '',
      `- item one of ${i}`,
      `- item two with **bold**`,
      `  - nested item`,
      '',
      i % 3 === 0 ? '```ts\nconst x = ' + i + ';\nconsole.log(x);\n```\n' : `> A quote in section ${i}.\n`,
      i % 4 === 0 ? `| A | B |\n| - | - |\n| ${i} | ${i * 2} |\n` : `1. first\n2. second\n`,
    );
  }
  return parts.join('\n');
}

/** The deploy page with the Problems board's mistakes in it. */
function demoPage(): string {
  return DEPLOY.replace('the same pipeline.', 'the same pipline.')
    .replace('Watch the **deploy-staging** job in CI.', 'Watch the **deploy-staging** job in Github CI.')
    .replace('3. Run the smoke tests against staging.', '3. Run the the smoke tests against staging.');
}

/** `[from, to)` of the `nth` occurrence of `needle` (from `skip` characters into it, `length` long). */
function find(text: string, needle: string, o: { skip?: number; length?: number; nth?: number } = {}): { from: number; to: number } {
  let at = -1;
  for (let i = 0; i <= (o.nth ?? 0); i++) at = text.indexOf(needle, at + 1);
  if (at < 0) throw new Error(`demo problem target not found: ${needle}`);
  const from = at + (o.skip ?? 0);
  return { from, to: from + (o.length ?? needle.length - (o.skip ?? 0)) };
}

const IGNORE = [
  { id: 'ignore-once', label: 'Ignore once' },
  { id: 'ignore-rule-page', label: 'Ignore rule on this page' },
];

/** The Problems board's examples on the demo page. */
function demoProblems(text: string): EditorProblem[] {
  const link = find(text, '../runbooks/incident-response.md');
  const spell = find(text, 'pipline');
  const term = find(text, 'Github');
  const rep = find(text, 'the the', { skip: 3 });
  const bracket = find(text, '[hotfix process]', { length: 1 });
  const close = find(text, '](../runbooks/incident-response.md)');
  return [
    {
      id: 'link',
      ...link,
      severity: 'error',
      rule: 'link/broken-internal',
      message: 'This link points to runbooks/incident-response.md, which doesn’t exist.',
      fixes: [
        { label: 'Change to runbooks/hotfix.md', edits: [{ ...link, insert: '../runbooks/hotfix.md' }] },
        {
          label: 'Remove link',
          edits: [
            { ...bracket, insert: '' },
            { ...close, insert: '' },
          ],
        },
      ],
      actions: IGNORE,
    },
    {
      id: 'spell',
      ...spell,
      severity: 'warning',
      rule: 'spelling/misspelled',
      message: 'Possible misspelling: “pipline” (English)',
      fixes: ['pipeline', 'piping', 'pipelines'].map((w) => ({ label: w, edits: [{ ...spell, insert: w }] })),
      actions: [
        { id: 'add-word-project', label: 'Add to project dictionary' },
        { id: 'add-word-personal', label: 'Add to my dictionary' },
        { id: 'ignore-once', label: 'Ignore once' },
      ],
    },
    {
      id: 'term',
      ...term,
      severity: 'warning',
      rule: 'terms/glossary',
      message: 'Write “GitHub”, as set in the project glossary.',
      fixes: [{ label: 'Change to GitHub', edits: [{ ...term, insert: 'GitHub' }] }],
      actions: IGNORE,
    },
    {
      id: 'repeat',
      ...rep,
      severity: 'warning',
      rule: 'spelling/repeated-word',
      message: 'Repeated word: “the the”',
      fixes: [{ label: 'Remove the second “the”', edits: [{ ...rep, insert: '' }] }],
      actions: [{ id: 'ignore-once', label: 'Ignore once' }],
    },
    {
      id: 'tag',
      ...find(text, 'v2.14.0'),
      severity: 'info',
      rule: 'leftovers/placeholder',
      message: 'This version looks like an example. Check it before publishing.',
      fixes: [],
      actions: [{ id: 'ignore-once', label: 'Ignore once' }],
    },
    {
      id: 'heading',
      ...find(text, '### Staging'),
      severity: 'info',
      rule: 'structure/heading-skip',
      message: 'This heading skips a level.',
      fixes: [],
      actions: IGNORE,
    },
  ];
}

/** 500 problems spread over the big page (NFR-03 with many decorations). */
function bigProblems(text: string): EditorProblem[] {
  const out: EditorProblem[] = [];
  for (const m of text.matchAll(/\b(paragraph|realistic|nested|wraps|item)\b|\.\/page-\d+\.md/g)) {
    if (out.length >= 500) break;
    const from = m.index;
    const to = from + m[0].length;
    const k = out.length;
    const link = m[0].startsWith('./');
    out.push({
      id: `p${k}`,
      from,
      to,
      severity: link ? 'error' : k % 3 === 1 ? 'info' : 'warning',
      rule: link ? 'link/broken-internal' : 'spelling/misspelled',
      message: `Problem ${k + 1}: “${m[0]}”.`,
      fixes: [{ label: m[0].toUpperCase(), edits: [{ from, to, insert: m[0].toUpperCase() }] }],
      actions: [{ id: 'ignore-once', label: 'Ignore once' }],
    });
  }
  return out;
}

const params = new URLSearchParams(location.search);
const demo = params.get('problems') === 'demo';
const big = params.get('page') === 'big';
const text = big ? bigPage() : demo ? demoPage() : DEPLOY;
const { text: canonical, encoding } = decode(new TextEncoder().encode(text));
const doc = createCanonicalDocument({ text: canonical, encoding, baseBlobOid: 'harness' });

const host: EditorHost = {
  suggestLinks: async (q) =>
    [
      { label: 'Deploy to production', detail: 'guides/deploy.md', href: 'deploy.md' },
      { label: 'Deploy steps', detail: 'Deploy to production › heading', href: 'deploy.md#deploy-steps' },
      { label: 'Incident response', detail: 'runbooks/incident-response.md', href: '../runbooks/incident-response.md' },
    ].filter((s) => !q || s.label.toLowerCase().includes(q.toLowerCase())),
  insertAsset: async (file) => ({ markdown: `![${file.name.replace(/\.[^.]+$/, '')}](../assets/${file.name})` }),
  assetUrl: (p) => `https://placehold.co/600x200?text=${encodeURIComponent(p)}`,
  renderMathPreview: (tex, display) => katex.renderToString(tex, { displayMode: display, throwOnError: true, trust: false }),
  renderMermaidPreview: async (source) => {
    const lines = source.split('\n');
    const bad = lines.findIndex((l) => l.includes('???'));
    if (bad >= 0) return { error: { message: 'Syntax error', line: bad + 1 } };
    const n = lines.length - 1;
    return {
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="60" role="img"><rect x="1" y="1" width="238" height="58" rx="8" fill="none" stroke="currentColor"/><text x="120" y="36" text-anchor="middle" font-size="13" fill="currentColor">${lines[0]?.split(' ')[0] ?? ''} · ${n} lines</text></svg>`,
      ariaLabel: `Diagram with ${n} lines`,
    };
  },
  createDiagram: async () => ({ markdown: '![Diagram](../assets/diagram.drawio.svg)' }),
};

const parent = document.getElementById('editor')!;
const mode = (params.get('mode') === 'source' ? 'source' : 'wysiwyg') as EditorMode;
const editor = createEditor({ parent, document: doc, mode, path: 'docs/guides/deploy.md' as never, style: DEFAULT_REPO_STYLE, host });

const status = document.getElementById('status')!;
const dirty = document.getElementById('dirty')!;
const bWys = document.getElementById('mode-wysiwyg')!;
const bSrc = document.getElementById('mode-source')!;
editor.state.subscribe((s) => {
  status.textContent = `Ln ${s.cursor.line}, Col ${s.cursor.column}`;
  dirty.textContent = s.dirty ? 'Unsaved changes' : '';
  bWys.setAttribute('aria-pressed', String(s.mode === 'wysiwyg'));
  bSrc.setAttribute('aria-pressed', String(s.mode === 'source'));
});
bWys.addEventListener('click', () => {
  editor.setMode('wysiwyg');
  editor.focus();
});
bSrc.addEventListener('click', () => {
  editor.setMode('source');
  editor.focus();
});
window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === '/') {
    e.preventDefault();
    editor.setMode(editor.mode === 'source' ? 'wysiwyg' : 'source');
    editor.focus();
  }
});

// Problems: what the app does with the editor's problem events (ignoring drops the problem; nothing is re-checked).
let problems: EditorProblem[] = demo ? (big ? bigProblems(canonical) : demoProblems(canonical)) : [];
const problemEvents: EditorEvent[] = [];
editor.events.subscribe((e) => {
  if (e.type !== 'problem-action' && e.type !== 'problem-fix' && e.type !== 'problems-changed' && e.type !== 'selection-action') return;
  problemEvents.push(e);
  if (e.type === 'problem-action' && e.action.startsWith('ignore')) {
    problems = problems.filter((p) => p.id !== e.id);
    editor.problems.set(problems);
  }
});
if (problems.length) editor.problems.set(problems);

declare global {
  interface Window {
    gitEditHarness: {
      editor: typeof editor;
      doc: typeof doc;
      text(): string;
      /** The demo problems (`?problems=demo`), in the offsets of the opened text. */
      problems(): EditorProblem[];
      /** `problem-action`, `problem-fix`, `problems-changed` and `selection-action` events, in order. */
      events: EditorEvent[];
    };
  }
}
// `?agent=1`: the app's "Agent" button at the end of the selection toolbar (FR-AI-32), in WYSIWYG and Source.
if (params.get('agent') === '1')
  editor.setSelectionActions([{ id: 'agent', label: 'Agent', hint: 'Press to let the agent rewrite the selection', icon: 'chat', popup: true }]);

window.gitEditHarness = { editor, doc, text: () => doc.text, problems: () => problems, events: problemEvents };
editor.focus();
