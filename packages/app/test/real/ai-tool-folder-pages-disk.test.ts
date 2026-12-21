// @vitest-environment node
/// <reference types="node" />
/**
 * delete_page on a folder page whose folder holds a file git ignores (FR-AI-11, FR-AI-25, FR-TREE-07), on a real disk:
 * real git and the desktop host core, with the real shell's AI file access (`createRealAiEnvironment`). The desktop
 * listing (`git ls-files --exclude-standard`) leaves the file out, while the workspace delete walks the disk and takes
 * it with the folder.
 */
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runTool } from '@gitedit/ai';
import type { RelPath } from '@gitedit/platform';
import { createToolHost } from '../../src/services/ai/toolHost';
import type { AiDrawio } from '../../src/services/ai/env';
import { createRealAiEnvironment } from '../../src/services/real/ai';
import { createGitHarness, until, type GitHarness } from './gitHarness';

const T = 90_000;
let h: GitHarness;
beforeAll(async () => {
  h = await createGitHarness('clean');
}, 120_000);
afterAll(async () => {
  await h?.dispose();
}, 60_000);

async function section(folder: string, files: Record<string, string>): Promise<void> {
  mkdirSync(join(h.repo, folder), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(h.repo, folder, name), text);
  await until(() => {
    const t = h.services.workspace.tree.get();
    if (![...(t?.nodes.values() ?? [])].some((n) => n.pagePath === `${folder}/README.md` && n.kind === 'folderPage')) throw new Error('not in the tree yet');
  });
}

describe('delete_page and the files git ignores (FR-AI-11)', () => {
  it(
    'refuses a section whose folder holds a file git ignores, counts it without naming it, and deletes nothing',
    async () => {
      // The tutorial's example app keeps its token in a .env that git ignores (the usual .gitignore line).
      appendFileSync(join(h.repo, '.gitignore'), '\n.env\n');
      await section('docs/quickstart', { 'README.md': '# Quickstart\n\nPut your token into the env file.\n', '.env': 'API_TOKEN=sk-live-123\n' });
      const env = createRealAiEnvironment(h.ctx, { workspace: h.services.workspace, diagrams: {} as AiDrawio });
      // The listing does not show it.
      expect((await env.files.listFiles('docs/quickstart')).map((f) => f.path)).toEqual(['docs/quickstart/README.md']);
      const host = createToolHost({
        services: () => h.services,
        env,
        appState: () => Promise.reject(new Error('not used')),
        diagram: () => null,
        noteImages: () => {},
      });
      const scope = { docsRoots: ['docs' as RelPath], wholeRepository: false, neverRead: [] };
      const r = await runTool(
        'delete_page',
        { path: 'docs/quickstart/README.md' },
        { host, scope, access: 'edit', caller: { kind: 'mcp', client: 'Claude Code' } },
      );
      const text = r.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n');
      // Regression: the section was deleted with the .env, and the agent heard only "Deleted docs/quickstart/README.md".
      expect(r.isError).toBe(true);
      expect(text).toContain('the whole folder with 1 other file, so delete_page does not do it');
      expect(text).toContain('only the user can delete this folder, in the page tree');
      expect(text).not.toContain('.env');
      expect(existsSync(join(h.repo, 'docs/quickstart/.env'))).toBe(true);
      expect(existsSync(join(h.repo, 'docs/quickstart/README.md'))).toBe(true);
      expect(h.trashed).toEqual([]);
    },
    T,
  );
});
