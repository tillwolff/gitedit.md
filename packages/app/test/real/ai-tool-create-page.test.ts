import { afterEach, describe, expect, it } from 'vitest';
import { runTool } from '@gitedit/ai';
import type { RelPath } from '@gitedit/platform';
import { createToolHost } from '../../src/services/ai/toolHost';
import type { AiEnvironment } from '../../src/services/ai/env';
import { ROOT, createHarness, type Harness } from './harness';

/**
 * create_page over the real services (FR-AI-24, FR-AI-27): a page the AI created is its change until the user commits,
 * also when the new page has no more than the text a new page starts with (a title only, or `# Title` as content).
 */
const FILES = {
  '.gitedit/config.yml': 'version: 1\nspaces:\n  - name: Docs\n    root: docs\n',
  'docs/README.md': '# Acme docs\n',
  'docs/guides/deploy.md': '# Deploy\n\nTag a release.\n',
};

let current: Harness | null = null;
afterEach(async () => {
  await current?.dispose();
  current = null;
});

async function setup() {
  const h = (current = await createHarness(FILES));
  await h.services.repositories.open(ROOT);
  await h.workspace.remote.idle();
  const host = createToolHost({
    services: () => h.services,
    env: { files: { checkPath: async () => {} } } as unknown as AiEnvironment,
    appState: () => Promise.reject(new Error('not used')),
    diagram: () => null,
    noteImages: () => {},
  });
  const call = async (name: string, input: Record<string, unknown>) => {
    const scope = { docsRoots: ['docs' as RelPath], wholeRepository: false, neverRead: [] };
    const r = await runTool(name, input, { host, scope, access: 'edit', caller: { kind: 'mcp', client: 'Claude Code' } });
    return { isError: r.isError, text: r.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n') };
  };
  return { h, call };
}

describe('create_page marks the new page as the AI’s', () => {
  it('with content, with a title only, and with content that is just the title', async () => {
    const { h, call } = await setup();
    expect(await call('create_page', { path: 'docs/guides/canary.md', content: '# Canary\n\nShip to 5% first.\n' })).toMatchObject({ isError: false });
    // Regression: these two got no mark (the new page already had the text), though the tool said "marked as yours".
    expect(await call('create_page', { path: 'docs/guides/rollback.md', title: 'Rollback' })).toMatchObject({
      isError: false,
      text: expect.stringContaining('marked as yours'),
    });
    expect(await call('create_page', { path: 'docs/guides/smoke-test.md', content: '# Smoke test\n' })).toMatchObject({ isError: false });
    expect(h.host.fs.readText('docs/guides/rollback.md')).toBe('# Rollback\n');
    expect(h.host.fs.readText('docs/guides/smoke-test.md')).toBe('# Smoke test\n');
    const marks = h.services.pages.changeMarks.get();
    for (const path of ['docs/guides/canary.md', 'docs/guides/rollback.md', 'docs/guides/smoke-test.md'])
      expect([path, marks.get(path)]).toEqual([path, { ai: 'Claude Code', ais: ['Claude Code'], external: false }]);
  });
});
