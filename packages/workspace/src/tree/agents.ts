import type { RelPath } from '@gitedit/platform';
import type { GitStatusLetter } from '@gitedit/git';
import type { AgentFileEntry, AgentFileKind } from '../tree';
import { isUnder } from '../core/paths';

/**
 * Agent instruction files (FR-AI-03, IMPLEMENTATION 3.8 "AI-readiness"): found anywhere in the repository, shown in
 * a dedicated tree section even outside the docs root: `**\/AGENTS.md`, `**\/CLAUDE.md`, `GEMINI.md`,
 * `.cursor/rules/**` (and the legacy `.cursorrules`) and `.github/copilot-instructions.md`.
 */
export function agentFileKind(path: RelPath): AgentFileKind | null {
  const segs = path.split('/');
  const name = segs[segs.length - 1] ?? '';
  const lower = name.toLowerCase();
  if (lower === 'agents.md') return 'agents';
  if (lower === 'claude.md') return 'claude';
  if (lower === 'gemini.md') return 'gemini';
  if (lower === '.cursorrules') return 'cursor-rules';
  const cursor = segs.indexOf('.cursor');
  if (cursor >= 0 && segs[cursor + 1] === 'rules' && segs.length > cursor + 2) return 'cursor-rules';
  if (path === '.github/copilot-instructions.md' || path.endsWith('/.github/copilot-instructions.md')) return 'copilot';
  return null;
}

/**
 * Agent files kept out of the page tree (FR-AI-03): the conventional upper-case `AGENTS.md`, `CLAUDE.md` and
 * `GEMINI.md`, and everything under `.cursor/rules` or Copilot's instructions. A lower-case `agents.md` may well be a
 * documentation page, so it stays in the tree.
 */
export function isHiddenAgentFile(path: RelPath): boolean {
  const kind = agentFileKind(path);
  if (kind === null) return false;
  if (kind === 'cursor-rules' || kind === 'copilot') return true;
  const name = path.slice(path.lastIndexOf('/') + 1);
  return name === 'AGENTS.md' || name === 'CLAUDE.md' || name === 'GEMINI.md';
}

export function detectAgentFiles(files: Iterable<{ path: RelPath; status: GitStatusLetter | null; deleted?: boolean }>, docsRoot: RelPath): AgentFileEntry[] {
  const out: AgentFileEntry[] = [];
  for (const f of files) {
    if (f.deleted) continue;
    const kind = agentFileKind(f.path);
    if (!kind) continue;
    const name = f.path.slice(f.path.lastIndexOf('/') + 1);
    out.push({ path: f.path, name, kind, status: f.status, insideDocsRoot: isUnder(f.path, docsRoot) });
  }
  out.sort((a, b) => depth(a.path) - depth(b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

function depth(p: string): number {
  let n = 0;
  for (let i = 0; i < p.length; i++) if (p.charCodeAt(i) === 47) n++;
  return n;
}
