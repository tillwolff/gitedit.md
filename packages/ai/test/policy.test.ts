import { describe, expect, it } from 'vitest';
import { allowedTools, canRead, canWrite, isAgentFile, isNeverRead, patternToRegExp, TOOL_DEFINITIONS, validate, type AiScope } from '../src';

const scope: AiScope = { docsRoots: ['docs'], wholeRepository: false, neverRead: [] };

describe('scope policy (FR-AI-10, FR-AI-11)', () => {
  it('reads the docs, agent files and .gitedit by default', () => {
    expect(canRead('docs/guides/deploy.md', scope).ok).toBe(true);
    expect(canRead('AGENTS.md', scope).ok).toBe(true);
    expect(canRead('packages/api/CLAUDE.md', scope).ok).toBe(true);
    expect(canRead('.cursor/rules/style.mdc', scope).ok).toBe(true);
    expect(canRead('.gitedit/checks.json', scope).ok).toBe(true);
    expect(canRead('src/index.ts', scope).ok).toBe(false);
  });

  it('reads other files only with the whole repository', () => {
    expect(canRead('src/index.ts', { ...scope, wholeRepository: true }).ok).toBe(true);
    expect(canWrite('src/index.ts', { ...scope, wholeRepository: true }).ok).toBe(false);
  });

  it('never reads secrets or .git, even in the docs', () => {
    for (const p of ['.env', 'docs/.env.local', 'docs/certs/server.pem', 'deploy/id_rsa', 'deploy/id_rsa.pub', '.git/config', 'docs/.npmrc', 'sub/.git/HEAD']) {
      expect({ path: p, ok: canRead(p, { ...scope, wholeRepository: true }).ok }).toEqual({ path: p, ok: false });
    }
  });

  it('applies the user’s own patterns', () => {
    const own = { ...scope, wholeRepository: true, neverRead: ['config/secrets.yml', 'private/**'] };
    expect(canRead('config/secrets.yml', own).ok).toBe(false);
    expect(canRead('private/a/b.txt', own).ok).toBe(false);
    expect(canRead('config/app.yml', own).ok).toBe(true);
  });

  it('writes only pages and assets in the docs roots, never config or agent files', () => {
    expect(canWrite('docs/guides/new.md', scope).ok).toBe(true);
    expect(canWrite('docs/AGENTS.md', scope).ok).toBe(false);
    expect(canWrite('.gitedit/config.yml', scope).ok).toBe(false);
    expect(canWrite('README.md', scope).ok).toBe(false);
    expect(canWrite('README.md', { ...scope, docsRoots: [''] }).ok).toBe(true);
    expect(canWrite('.gitedit/config.yml', { ...scope, docsRoots: [''] }).ok).toBe(false);
  });

  it('never writes a protected file under another letter case or a Windows alias (case-insensitive volumes)', () => {
    // Regression: docs/claude.md and .GitEdit/config.yml passed, and on Windows and macOS they are those very files.
    const root = { ...scope, docsRoots: [''] };
    for (const path of ['docs/claude.md', 'docs/Agents.MD', '.GitEdit/config.yml', '.GITEDIT', '.Cursor/Rules/x.mdc', '.GitHub/Copilot-Instructions.md'])
      expect([path, canWrite(path, root).ok]).toEqual([path, false]);
    for (const path of ['docs/.GIT/hooks/pre-commit', 'docs/.git./config', 'GIT~1/config']) expect([path, canWrite(path, root).ok]).toEqual([path, false]);
    for (const path of ['.Git/config', 'GIT~1/HEAD']) expect([path, canRead(path, root).ok]).toEqual([path, false]);
    // Reading keeps the exact names (another case is another file on Linux).
    expect(isAgentFile('docs/agents.md')).toBe(false);
    expect(isAgentFile('docs/agents.md', { anyCase: true })).toBe(true);
  });

  it('recognizes agent files and never-read patterns', () => {
    expect(isAgentFile('.github/copilot-instructions.md')).toBe(true);
    expect(isAgentFile('docs/agents.md')).toBe(false);
    expect(isNeverRead('a/b/.env.production')).toBe(true);
    expect(patternToRegExp('*.key').test('docs/x.key')).toBe(true);
    expect(patternToRegExp('*.key').test('docs/x.keynote')).toBe(false);
  });
});

describe('tool definitions (FR-AI-08)', () => {
  it('has unique names, about 30 tools, and valid object schemas', () => {
    const names = TOOL_DEFINITIONS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names.length).toBeLessThanOrEqual(32);
    for (const t of TOOL_DEFINITIONS) {
      expect(t.inputSchema.type).toBe('object');
      expect(t.annotations.readOnlyHint).toBe(t.access === 'read');
      for (const r of t.inputSchema.required ?? []) expect(t.inputSchema.properties[r], `${t.name}.${r}`).toBeDefined();
    }
  });

  it('offers tools by access level and whole-repository switch', () => {
    expect(allowedTools('off', true)).toHaveLength(0);
    const read = allowedTools('read', false).map((t) => t.name);
    expect(read).toContain('read_page');
    expect(read).not.toContain('edit_page');
    expect(read).not.toContain('read_file');
    expect(allowedTools('read', true).map((t) => t.name)).toContain('read_file');
    expect(allowedTools('edit', false).map((t) => t.name)).toContain('edit_page');
  });

  it('validates input', () => {
    const def = TOOL_DEFINITIONS.find((t) => t.name === 'edit_page')!;
    expect(validate(def.inputSchema, { path: 'docs/a.md', version: 'v1', edits: [{ old: 'a', new: 'b' }] })).toEqual([]);
    expect(validate(def.inputSchema, { path: 'docs/a.md', edits: [] }).join(' ')).toMatch(/version is required.*at least 1/);
    expect(validate(def.inputSchema, { path: 'docs/a.md', version: 'v', edits: [{ old: 'a', new: 'b' }], extra: 1 })).toEqual([
      'input.extra is not a known field.',
    ]);
  });
});
