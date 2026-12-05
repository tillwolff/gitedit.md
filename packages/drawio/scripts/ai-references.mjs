// `pnpm --filter @gitedit/drawio run update-ai-references [<commit>]`: brings the AI reference texts up to date with
// jgraph/drawio-mcp, draw.io's official AI tooling (FR-AI-42, D-34, D-43). Default: the newest commit of its main branch.
//
// - Fetches the commit into `vendor/.cache/drawio-mcp` (a blob-filtered clone, git-ignored) and reads each file of
//   `FILES` there, byte for byte.
// - Applies our modifications (links the model cannot follow; each must match exactly once, so an upstream change that
//   moves one fails here instead of shipping a dead link), prepends the provenance line and writes the files to
//   `webapp/gitedit/ai/`, which the shim serves (`get_drawio_reference`).
// - Records the commit and the SHA-256 of each upstream file in `webapp/gitedit/ai/drawio-mcp.json`.
// - Writes `xml-essentials.md` also as `packages/ai/src/tools/drawioEssentials.ts`: the create_diagram description
//   carries it, as drawio-mcp's own open_drawio_xml description does.
//
// Review the diff of the references afterwards: a new style key may be newer than the bundled draw.io (drawio.json).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RAW_GIT } from './webapp.mjs';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPOSITORY = 'https://github.com/jgraph/drawio-mcp';
const outDir = join(pkgRoot, 'webapp', 'gitedit', 'ai');
const pinFile = join(outDir, 'drawio-mcp.json');
const essentialsModule = resolve(pkgRoot, '..', 'ai', 'src', 'tools', 'drawioEssentials.ts');
const cache = join(pkgRoot, 'vendor', '.cache', 'drawio-mcp');

/**
 * Longest reference text: `get_drawio_reference` returns at most `MAX_RESULT_CHARS` (60,000) characters of a result,
 * and the shim puts a line about the bundled draw.io version in front.
 */
export const MAX_REFERENCE_CHARS = 58_000;

/** The files we take from drawio-mcp: `edits` are `[upstream text, our text]`, each found exactly once. */
export const FILES = [
  {
    name: 'xml-reference.md',
    source: 'shared/xml-reference.md',
    note: 'links to GitHub replaced with get_drawio_reference',
    edits: [
      [
        'Complete style reference (all shape types, style properties, color palettes, HTML labels, and more): https://github.com/jgraph/drawio-mcp/blob/main/shared/style-reference.md\n\nXML Schema (XSD): https://github.com/jgraph/drawio-mcp/blob/main/shared/mxfile.xsd',
        'The complete style reference (all shape types, style properties, colour palettes, HTML labels and more): call `get_drawio_reference` with topic `style`.',
      ],
    ],
  },
  {
    name: 'style-reference.md',
    source: 'shared/style-reference.md',
    note: 'links to the schema on GitHub and to the guide on drawio.com removed',
    edits: [
      [
        'This document is a companion to [`mxfile.xsd`](https://github.com/jgraph/drawio-mcp/blob/main/shared/mxfile.xsd) and provides',
        'This document is a companion to the mxfile XML schema and provides',
      ],
      ['\n\nSee also: [Generate and validate draw.io diagrams with AI](https://www.drawio.com/docs/reference/diagram-generation/)', ''],
    ],
  },
  {
    name: 'mermaid-reference.md',
    source: 'shared/mermaid-reference.md',
    note: 'link to a GitHub discussion removed',
    edits: [['\n\n_Canonical list & dialog/ELK docs: <https://github.com/jgraph/drawio/discussions/5643>._', '']],
  },
  { name: 'xml-essentials.md', source: 'shared/xml-essentials.md', note: null, edits: [] },
  { name: 'LICENSE.drawio-mcp.txt', source: 'LICENSE', note: null, edits: [], license: true },
];

function git(args, o = {}) {
  const r = spawnSync('git', [...RAW_GIT, ...args], { cwd: cache, encoding: o.buffer ? 'buffer' : 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed (${r.status ?? r.signal}): ${String(r.stderr).trim()}`);
  return r.stdout;
}

/** The commit to take: the argument, else the head of drawio-mcp's main branch. */
function resolveCommit(arg) {
  if (arg) return arg;
  const r = spawnSync('git', ['ls-remote', REPOSITORY, 'refs/heads/main'], { encoding: 'utf8' });
  const sha = r.status === 0 ? /^([0-9a-f]{40})\s/.exec(r.stdout)?.[1] : undefined;
  if (!sha) throw new Error(`Could not read the head of ${REPOSITORY}: ${String(r.stderr).trim()}`);
  return sha;
}

async function fetchCommit(ref) {
  if (!existsSync(join(cache, '.git'))) {
    await mkdir(cache, { recursive: true });
    git(['init', '-q']);
    git(['remote', 'add', 'origin', REPOSITORY]);
  }
  git(['fetch', '-q', '--depth', '1', '--filter=blob:none', 'origin', ref]);
  return git(['rev-parse', 'FETCH_HEAD^{commit}']).trim();
}

/** `text` with our edits applied; throws when an upstream text is missing or found more than once. */
export function applyEdits(name, text, edits) {
  let out = text;
  for (const [from, to] of edits) {
    const at = out.indexOf(from);
    if (at === -1 || out.indexOf(from, at + 1) !== -1)
      throw new Error(`${name}: expected ${JSON.stringify(from.slice(0, 80))}… exactly once upstream. Update the edit in scripts/ai-references.mjs.`);
    out = out.slice(0, at) + to + out.slice(at + from.length);
  }
  return out;
}

/** The provenance line at the top of a reference (Apache-2.0 4(b): modified files say so). */
export function provenance(file, commit) {
  return file.note
    ? `<!-- Modified from jgraph/drawio-mcp ${file.source} at ${commit} (Apache-2.0, see LICENSE.drawio-mcp.txt): ${file.note}. -->\n`
    : `<!-- From jgraph/drawio-mcp ${file.source} at ${commit} (Apache-2.0, see LICENSE.drawio-mcp.txt), unchanged. -->\n`;
}

/** A TypeScript string literal in the repository's style (single quotes). */
function tsString(s) {
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function essentialsSource(text, commit) {
  const lines = text.replace(/\n+$/, '').split('\n');
  return [
    `// Generated by \`pnpm --filter @gitedit/drawio run update-ai-references\` from jgraph/drawio-mcp shared/xml-essentials.md`,
    `// at ${commit} (Apache-2.0, see packages/drawio/webapp/gitedit/ai/LICENSE.drawio-mcp.txt). Do not edit.`,
    '',
    "/** drawio-mcp's condensed rules for draw.io XML, which its open_drawio_xml description carries (FR-AI-42, D-43). */",
    'export const DRAWIO_XML_ESSENTIALS = [',
    ...lines.map((l) => `  ${tsString(l)},`),
    "].join('\\n');",
    '',
  ].join('\n');
}

async function main() {
  const commit = await fetchCommit(resolveCommit(process.argv[2]));
  console.log(`[drawio] AI references from jgraph/drawio-mcp ${commit}`);
  const pin = {
    repository: REPOSITORY,
    license: 'Apache-2.0',
    note: 'Reference texts for AI (FR-AI-42, D-43), written by `pnpm --filter @gitedit/drawio run update-ai-references` and modified as their first line says. No NOTICE file upstream; the licence ships as LICENSE.drawio-mcp.txt.',
    files: {},
  };
  for (const file of FILES) {
    const bytes = git(['show', `${commit}:${file.source}`], { buffer: true });
    const upstream = bytes.toString('utf8');
    const text = applyEdits(file.name, upstream, file.edits);
    const out = file.license ? text : provenance(file, commit) + text;
    if (!file.license && out.length > MAX_REFERENCE_CHARS)
      throw new Error(`${file.name} has ${out.length} characters, more than get_drawio_reference returns (${MAX_REFERENCE_CHARS}). Page it first.`);
    await writeFile(join(outDir, file.name), out);
    pin.files[file.name] = { source: file.source, commit, sha256: createHash('sha256').update(bytes).digest('hex') };
    if (file.name === 'xml-essentials.md') await writeFile(essentialsModule, essentialsSource(text, commit));
    console.log(`[drawio]   ${file.name} (${out.length} characters)`);
  }
  await writeFile(pinFile, `${JSON.stringify(pin, null, 2)}\n`);
  console.log('[drawio] done. Review the diff: style keys newer than the bundled draw.io only show in newer versions.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
