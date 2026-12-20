import { describe, expect, it } from 'vitest';
import { GitEditError, type RelPath } from '@gitedit/platform';
import { runTool, versionOf, type AccessLevel, type AiScope, type AiToolHost, type ToolRunContext } from '../src';

/**
 * What `runTool` checks before and around every host call (FR-AI-08 to FR-AI-16, #188): the access level and "Read the
 * whole repository", the input schema, repository-relative paths, the read and write scope, and how failures are worded
 * for the agent. Every refusal must stop before the host is asked to touch a file.
 */
const scope: AiScope = { docsRoots: ['docs'], wholeRepository: false, neverRead: ['docs/internal/*'] };
const PAGE = 'docs/guides/deploy.md';

type Impl = { [K in keyof AiToolHost]?: (...args: Parameters<AiToolHost[K]>) => unknown };

/** A host that records every call; methods not given throw, so an unexpected call fails the result. */
function spyHost(impl: Impl = {}) {
  const calls: { method: string; args: unknown[] }[] = [];
  const host = new Proxy({} as AiToolHost, {
    get(_t, method: string) {
      return async (...args: unknown[]) => {
        calls.push({ method, args });
        const fn = (impl as Record<string, ((...a: unknown[]) => unknown) | undefined>)[method];
        if (!fn) throw new Error(`unexpected host call: ${method}`);
        return fn(...args);
      };
    },
  });
  return { host, calls, methods: () => calls.map((c) => c.method) };
}

function run(name: string, input: unknown, o: { impl?: Impl; access?: AccessLevel; scope?: AiScope; signal?: AbortSignal } = {}) {
  const spy = spyHost(o.impl);
  const ctx: ToolRunContext = { host: spy.host, scope: o.scope ?? scope, access: o.access ?? 'edit', caller: { kind: 'chat' }, signal: o.signal };
  return runTool(name, input, ctx).then((r) => ({ ...r, text: r.content.map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n'), spy }));
}

describe('access level and whole repository (FR-AI-08, FR-AI-09, FR-AI-11, #188)', () => {
  it('refuses a tool that does not exist', async () => {
    const r = await run('rm_rf', {});
    expect(r.isError).toBe(true);
    expect(r.text).toBe('There is no tool named rm_rf.');
    expect(r.activity).toMatchObject({ tool: 'rm_rf', ok: false, summary: 'rm_rf (failed)' });
    expect(r.spy.calls).toEqual([]);
  });

  it('with access off no tool runs, not even reading', async () => {
    const r = await run('read_page', { path: PAGE }, { access: 'off' });
    expect(r.isError).toBe(true);
    expect(r.text).toBe("read_page is not allowed: the user's AI access level for this repository is off.");
    expect(r.spy.calls).toEqual([]);
  });

  it('with Read only the write tools are refused and nothing is written', async () => {
    for (const [name, input] of [
      ['edit_page', { path: PAGE, version: 'v1', edits: [{ old: 'a', new: 'b' }] }],
      ['create_page', { path: 'docs/new.md' }],
      ['delete_page', { path: PAGE }],
      ['replace_asset', { path: 'docs/a.png', data: 'AAAA' }],
    ] as const) {
      const r = await run(name, input, { access: 'read' });
      expect(r.isError).toBe(true);
      expect(r.text).toBe(`${name} is not allowed: the user's AI access level for this repository is Read.`);
      expect(r.spy.calls).toEqual([]);
    }
  });

  it('the whole-repository tools need "Read the whole repository", and run with it', async () => {
    const off = await run('read_file', { path: 'src/app.ts' });
    expect(off.isError).toBe(true);
    expect(off.text).toBe('read_file needs "Read the whole repository", which the user has not turned on for this repository.');
    expect(off.spy.calls).toEqual([]);
    // With access off the reason is the access level, not the switch.
    expect((await run('read_file', { path: 'src/app.ts' }, { access: 'off' })).text).toMatch(/access level for this repository is off/);
    const on = await run('read_file', { path: 'src/app.ts' }, { scope: { ...scope, wholeRepository: true }, impl: { readFile: async () => ({ text: 'x' }) } });
    expect(on.isError).toBe(false);
    expect(on.text).toContain('src/app.ts, 1 lines (read only).');
  });
});

describe('input checks (FR-AI-08, #188)', () => {
  it('refuses input that does not fit the schema before the host is called', async () => {
    const missing = await run('read_page', {});
    expect(missing.isError).toBe(true);
    expect(missing.text).toMatch(/^The input does not fit read_page: /);
    expect(missing.text).toContain('path');
    const wrongType = await run('read_page', { path: 42 });
    expect(wrongType.text).toMatch(/^The input does not fit read_page: /);
    const outOfRange = await run('read_page', { path: PAGE, lineCount: 5000 });
    expect(outOfRange.text).toMatch(/^The input does not fit read_page: /);
    const noEdits = await run('edit_page', { path: PAGE, version: 'v1', edits: [] });
    expect(noEdits.text).toMatch(/^The input does not fit edit_page: /);
    for (const r of [missing, wrongType, outOfRange, noEdits]) expect(r.spy.calls).toEqual([]);
  });

  it('treats input that is not an object as empty', async () => {
    for (const input of [null, 'docs/a.md', ['docs/a.md'], 7]) {
      const r = await run('read_page', input);
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/^The input does not fit read_page: /);
      expect(r.activity.input).toEqual({});
    }
    // Tools without required input still run.
    const ws = await run('get_workspace', null, {
      impl: { workspace: async () => ({ name: 'acme/docs', absPath: null, branch: null, merging: false, docsRoots: [] }) },
    });
    expect(ws.isError).toBe(false);
    expect(ws.text).toContain('Branch: (detached)');
  });

  it('the activity log keeps paths and short values but never the text written (FR-AI-14)', async () => {
    const content = 'Secret plan: ship on Friday.';
    const r = await run('create_page', { path: 'docs/plan.md', content, title: 'Plan' }, { impl: { createPage: async () => undefined } });
    expect(r.isError).toBe(false);
    expect(r.activity.input).toEqual({ path: 'docs/plan.md', content: `(${content.length} characters)`, title: 'Plan' });
    expect(JSON.stringify(r.activity)).not.toContain('Friday');
    const edit = await run(
      'edit_page',
      { path: PAGE, version: 'v0', edits: [{ old: 'a', new: 'b' }], long: 'x'.repeat(201), opts: { a: 1, b: 2 } },
      { impl: { readPage: async () => ({ text: 'a', title: 'A' }) } },
    );
    expect(edit.activity.input).toMatchObject({ edits: '(1 items)', long: '(201 characters)', opts: '(2 fields)' });
  });
});

describe('paths the agent may not use (FR-AI-10, FR-AI-11, #188)', () => {
  it('refuses absolute paths and paths that leave the repository', async () => {
    for (const path of ['/etc/passwd', 'C:\\Windows\\win.ini', '../outside.md', 'docs/../../outside.md']) {
      const r = await run('read_page', { path });
      expect(r.isError).toBe(true);
      expect(r.text).toBe(`${path} is not a repository-relative path. Use paths like docs/guides/deploy.md.`);
      expect(r.spy.calls).toEqual([]);
    }
  });

  it('never reads or writes inside .git, however the path spells it', async () => {
    const whole = { ...scope, wholeRepository: true };
    for (const path of [
      '.git/config',
      'docs/../.git/config',
      '.GIT/HEAD',
      'docs/sub/.git/config',
      '.git./config',
      'GIT~1/config',
      'docs\\.git\\hooks\\pre-commit',
    ]) {
      const read = await run('read_file', { path }, { scope: whole });
      expect(read.text).toBe('Files inside .git are never read.');
      const write = await run('replace_asset', { path, data: 'AAAA' }, { scope: whole });
      expect(write.text).toBe('Files inside .git are never changed by AI.');
      expect([...read.spy.calls, ...write.spy.calls]).toEqual([]);
    }
  });

  it('never reads files that may hold secrets or that the user keeps from AI, even with the whole repository', async () => {
    const whole = { ...scope, wholeRepository: true };
    for (const path of ['.env', 'docs/.env.production', 'deploy/server.pem', 'docs/internal/pay.md']) {
      const r = await run('read_file', { path }, { scope: whole });
      expect(r.text).toBe(`${path} may hold secrets, so AI never reads it.`);
      expect(r.spy.calls).toEqual([]);
    }
  });

  it('reads outside the docs only with "Read the whole repository", and says how to allow it', async () => {
    const r = await run('read_page', { path: 'README.md' });
    expect(r.text).toBe('README.md is outside the docs (docs/). The user can allow reading the whole repository in Settings > AI.');
    expect(r.spy.calls).toEqual([]);
    // Agent instructions and the GitEdit settings are readable, as the conventions of the repository.
    for (const path of ['AGENTS.md', '.gitedit/config.yml']) {
      const ok = await run('read_page', { path }, { impl: { readPage: async () => ({ text: 'x', title: 'x' }) } });
      expect(ok.isError).toBe(false);
    }
  });

  it('never changes agent instructions or GitEdit settings, in any letter case, nor files outside the docs', async () => {
    const cases: [string, string][] = [
      ['docs/AGENTS.md', 'docs/AGENTS.md holds instructions for AI agents, which AI never changes.'],
      ['docs/claude.md', 'docs/claude.md holds instructions for AI agents, which AI never changes.'],
      ['.cursor/rules/style.mdc', '.cursor/rules/style.mdc holds instructions for AI agents, which AI never changes.'],
      ['.GitEdit/config.yml', 'The .gitedit folder holds GitEdit settings, which AI never changes.'],
      ['docs/.env', 'docs/.env may hold secrets, so AI never changes it.'],
      ['src/index.md', 'AI changes only files in the docs (docs/).'],
    ];
    for (const [path, reason] of cases) {
      const r = await run('create_page', { path, content: '# x' }, { scope: { ...scope, wholeRepository: true } });
      expect(r.text).toBe(reason);
      expect(r.spy.calls).toEqual([]);
    }
  });

  it('moves are refused when either end is out of scope, before anything moves', async () => {
    const out = await run('move_page', { path: PAGE, to: 'AGENTS.md' });
    expect(out.text).toBe('AGENTS.md holds instructions for AI agents, which AI never changes.');
    const from = await run('move_asset', { path: 'src/logo.png', to: 'docs/logo.png' });
    expect(from.text).toBe('AI changes only files in the docs (docs/).');
    const escape = await run('move_page', { path: PAGE, to: '../elsewhere.md' });
    expect(escape.text).toMatch(/is not a repository-relative path/);
    expect([...out.spy.calls, ...from.spy.calls, ...escape.spy.calls]).toEqual([]);
  });

  it('a folder filter outside the scope is refused, not listed', async () => {
    const pages = await run('list_pages', { folder: '.git' });
    expect(pages.text).toBe('Files inside .git are never read.');
    const search = await run('search', { query: 'pay', folder: 'src' });
    expect(search.text).toBe('src is outside the docs (docs/). The user can allow reading the whole repository in Settings > AI.');
    const files = await run('list_files', { folder: '.git' }, { scope: { ...scope, wholeRepository: true } });
    expect(files.text).toBe('Files inside .git are never read.');
    expect([...pages.spy.calls, ...search.spy.calls, ...files.spy.calls]).toEqual([]);
  });

  it('an open diagram the caller may not read is refused, not shown', async () => {
    const r = await run(
      'get_open_diagram',
      {},
      {
        impl: {
          openDiagram: async () => ({
            path: 'docs/internal/infra.drawio',
            version: 'v1',
            currentPage: null,
            selection: [],
            pages: [{ id: 'p', name: 'Prod', xml: '<secret/>' }],
          }),
        },
      },
    );
    expect(r.isError).toBe(true);
    expect(r.text).toBe('docs/internal/infra.drawio may hold secrets, so AI never reads it.');
    expect(r.activity.read).toEqual([]);
  });
});

describe('failures worded for the agent (FR-AI-15, #188)', () => {
  const failing = (err: unknown) => ({ readPage: async () => Promise.reject(err) });

  it('maps GitEditError codes to what the agent can do next', async () => {
    expect((await run('read_page', { path: PAGE }, { impl: failing(new GitEditError('NOT_FOUND', `${PAGE} does not exist.`)) })).text).toBe(
      `${PAGE} does not exist. Check the path with list_pages.`,
    );
    expect((await run('read_page', { path: PAGE }, { impl: failing(new GitEditError('CANCELLED', 'aborted by host')) })).text).toBe(
      'The request was cancelled.',
    );
    expect((await run('read_page', { path: PAGE }, { impl: failing(new GitEditError('NO_REPOSITORY', 'no repo')) })).text).toBe(
      'No repository is open in GitEdit.md.',
    );
    expect((await run('read_page', { path: PAGE }, { impl: failing(new GitEditError('TOO_LARGE', 'The page is too large.')) })).text).toBe(
      'The page is too large.',
    );
  });

  it('recognises errors from another realm by their shape, and words any other failure', async () => {
    // Errors that crossed a worker or RPC boundary are plain objects, not GitEditError instances.
    const crossRealm = Object.assign(new Error('gone'), { name: 'GitEditError', code: 'NOT_FOUND' });
    expect((await run('read_page', { path: PAGE }, { impl: failing(crossRealm) })).text).toBe('gone Check the path with list_pages.');
    expect((await run('read_page', { path: PAGE }, { impl: failing(new TypeError('boom')) })).text).toBe('boom');
    const r = await run('read_page', { path: PAGE }, { impl: failing('just a string') });
    expect(r).toMatchObject({ isError: true, text: 'just a string' });
    expect(r.activity).toMatchObject({ ok: false, summary: 'read_page (failed)', read: [] });
  });

  it('does not call the host once the request is cancelled', async () => {
    const ctrl = new AbortController();
    ctrl.abort(new GitEditError('CANCELLED', 'The user stopped the chat.'));
    const r = await run('delete_page', { path: PAGE }, { signal: ctrl.signal });
    expect(r.isError).toBe(true);
    expect(r.text).toBe('The request was cancelled.');
    expect(r.spy.calls).toEqual([]);
  });

  it('counts the size of what was returned, text and images', async () => {
    const r = await run(
      'read_asset',
      { path: 'docs/a.png' },
      {
        impl: { readAsset: async () => ({ kind: 'image', width: 2, height: 1, size: 70, image: { mediaType: 'image/png', data: 'QUJD' } }) },
      },
    );
    expect(r.isError).toBe(false);
    expect(r.content).toHaveLength(2);
    expect(r.activity.size).toBe((r.content[0] as { text: string }).text.length + 4);
    expect(r.activity).toMatchObject({ ok: true, read: ['docs/a.png'], summary: 'Read docs/a.png' });
  });
});

describe('reading in pages and cuts (FR-AI-12, FR-AI-13, #188)', () => {
  const lines = Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join('\n');

  it('read_page numbers lines, pages long pages and says where to read on', async () => {
    const r = await run('read_page', { path: PAGE, startLine: 401, lineCount: 100 }, { impl: { readPage: async () => ({ text: lines, title: 'Deploy' }) } });
    expect(r.text).toContain(`${PAGE} — Deploy\nversion: ${versionOf(lines)}\n1000 lines.`);
    expect(r.text).toContain('Showing lines 401-500 of 1000. Read on with startLine: 501.');
    expect(r.text).toContain('  401\tline 401');
    expect(r.text).not.toContain('line 501');
    // The page's text is marked as repository content, never as the user's words.
    expect(r.text).toContain(`<repository-content source="${PAGE}">`);
  });

  it('read_page at a revision is read only and has no version to edit with', async () => {
    const seen: unknown[] = [];
    const r = await run(
      'read_page',
      { path: PAGE, revision: 'main~1' },
      {
        impl: { readPage: async (_p, o) => (seen.push(o), { text: 'old', title: 'Deploy' }) },
      },
    );
    expect(seen).toEqual([{ revision: 'main~1' }]);
    expect(r.text).toContain('At revision main~1 (read only).');
    expect(r.text).not.toContain('version:');
    expect(r.activity.summary).toBe(`Read ${PAGE} at main~1`);
  });

  it('read_file says when a file is binary instead of returning its bytes', async () => {
    const r = await run(
      'read_file',
      { path: 'bin/tool' },
      { scope: { ...scope, wholeRepository: true }, impl: { readFile: async () => ({ binary: true, size: 2048 }) } },
    );
    expect(r.text).toBe('bin/tool is a binary file (2.0 KB).');
  });

  it('long results are cut and say how much was left out', async () => {
    const r = await run('diff', { path: PAGE }, { impl: { diff: async () => ({ kind: 'text', text: 'x'.repeat(60_010) }) } });
    expect(r.text).toContain('[Cut: 10 more characters.]');
    expect(r.text.length).toBeLessThan(61_000);
  });

  it('lists are paged with a cursor', async () => {
    const files = Array.from({ length: 5 }, (_, i) => ({ path: `docs/f${i}.md`, size: 10 }));
    const whole = { ...scope, wholeRepository: true };
    const first = await run('list_files', { limit: 2 }, { scope: whole, impl: { listFiles: async () => files } });
    expect(first.text).toBe('5 file(s):\n- docs/f0.md (10 B)\n- docs/f1.md (10 B)\nShowing 1-2 of 5. Continue with cursor: "2".');
    const last = await run('list_files', { limit: 2, cursor: '4' }, { scope: whole, impl: { listFiles: async () => files } });
    expect(last.text).toBe('5 file(s):\n- docs/f4.md (10 B)\nShowing 5-5 of 5.');
    // A cursor that is not a number starts at the beginning.
    const bad = await run('list_files', { limit: 2, cursor: 'abc' }, { scope: whole, impl: { listFiles: async () => files } });
    expect(bad.text).toContain('Showing 1-2 of 5.');
  });
});

describe('write tools check their arguments before writing (FR-AI-22 to FR-AI-26, #188)', () => {
  it('create_page needs a .md path and an existing template', async () => {
    const notMd = await run('create_page', { path: 'docs/notes.txt' });
    expect(notMd.text).toBe('A page path must end in .md.');
    expect(notMd.spy.calls).toEqual([]);
    const noTemplate = await run('create_page', { path: 'docs/new.md', template: 'rfc' }, { impl: { pageTemplate: async () => null } });
    expect(noTemplate.text).toMatch(/^There is no page template named rfc\. get_conventions lists them\./);
    expect(noTemplate.spy.methods()).toEqual(['pageTemplate']);
  });

  it('create_page fills the template title, or starts with a heading from the file name', async () => {
    const created: string[] = [];
    const impl: Impl = {
      createPage: async (_p, content) => void created.push(content),
      pageTemplate: async () => '---\ntitle: {{ title }}\n---\n# {{title}}\n',
    };
    await run('create_page', { path: 'docs/release_notes-2026.md', template: 'note' }, { impl });
    await run('create_page', { path: 'docs/release_notes-2026.md' }, { impl });
    await run('create_page', { path: 'docs/x.md', title: 'Given' }, { impl });
    expect(created).toEqual(['---\ntitle: release notes 2026\n---\n# release notes 2026\n', '# release notes 2026\n', '# Given\n']);
  });

  it('add_asset refuses a name with folders and data that is not base64, and writes nothing', async () => {
    for (const name of ['../evil.png', 'sub/x.png', 'sub\\x.png']) {
      const r = await run('add_asset', { page: PAGE, name, data: 'AAAA' });
      expect(r.text).toBe('name is a file name, without folders.');
      expect(r.spy.calls).toEqual([]);
    }
    const bad = await run('add_asset', { page: PAGE, name: 'x.png', data: 'not base64!' });
    expect(bad.text).toBe('data is not valid base64.');
    expect(bad.spy.calls).toEqual([]);
  });

  it('add_asset accepts a data URL with line breaks and inserts the image with its alt text', async () => {
    const stored: Uint8Array[] = [];
    let page = 'Intro.\n\nOutro.\n';
    const r = await run(
      'add_asset',
      { page: PAGE, name: 'pipe.png', data: 'data:image/png;base64,QU\nJD', after: 'Intro.', alt: 'The [pipeline]' },
      {
        impl: {
          addAsset: async (_p, file) => (
            stored.push(file.bytes),
            { path: 'docs/guides/deploy/pipe.png', markdown: '![pipe](deploy/pipe.png)', oversize: true }
          ),
          readPage: async () => ({ text: page, title: 'Deploy' }),
          editPage: async (_p, edits) => {
            for (const e of edits) page = page.slice(0, e.from) + e.insert + page.slice(e.to);
          },
        },
      },
    );
    expect(r.isError).toBe(false);
    expect(new TextDecoder().decode(stored[0])).toBe('ABC');
    expect(page).toBe('Intro.\n\n![The pipeline](deploy/pipe.png)\n\nOutro.\n');
    expect(r.text).toBe(
      `Stored docs/guides/deploy/pipe.png (3 B) and inserted it into ${PAGE} (marked as yours). It is larger than the repository's size warning.`,
    );
    expect(r.activity.changed).toEqual(['docs/guides/deploy/pipe.png', PAGE]);
  });

  /** A repository in memory: the page, and the files add_asset and create_diagram store (each call a new file). */
  function repository(text: string) {
    let page = text;
    const stored = new Map<string, string>();
    const store = (name: string) => {
      let path = `docs/guides/deploy/${name}`;
      for (let n = 1; stored.has(path); n++) path = `docs/guides/deploy/${name.replace('.', `-${n}.`)}`;
      stored.set(path, name);
      return path;
    };
    const impl: Impl = {
      readPage: async () => ({ text: page, title: 'Deploy' }),
      editPage: async (_p, edits) => {
        for (const e of [...edits].sort((a, b) => b.from - a.from)) page = page.slice(0, e.from) + e.insert + page.slice(e.to);
      },
      addAsset: async (_p, file) => {
        const path = store(file.name);
        return { path: path as RelPath, markdown: `![a](${path.slice('docs/guides/'.length)})`, oversize: false };
      },
      createDiagram: async () => {
        const path = store('diagram.drawio.svg');
        return { path: path as RelPath, markdown: `![Diagram](${path.slice('docs/guides/'.length)})` };
      },
    };
    return { impl, stored, page: () => page };
  }

  it('add_asset and create_diagram store nothing when the insertion point is missing or not unique (regression, #188)', async () => {
    // Regression: the file was stored before the quoted text was looked up, so a failed call left it in the repository,
    // and each retry stored another copy.
    const repo = repository('Step.\nStep.\n');
    const calls: [string, Record<string, unknown>][] = [
      ['add_asset', { page: PAGE, name: 'a.png', data: 'AAAA', after: 'Missing' }],
      ['add_asset', { page: PAGE, name: 'a.png', data: 'AAAA', after: 'Step.' }],
      ['create_diagram', { page: PAGE, mermaid: 'graph TD; A-->B', after: 'Missing' }],
      ['create_diagram', { page: PAGE, mermaid: 'graph TD; A-->B', after: 'Step.' }],
    ];
    for (const [name, input] of calls) {
      const r = await run(name, input, { impl: repo.impl });
      expect(r.isError).toBe(true);
      expect(r.text).toBe(
        input['after'] === 'Missing'
          ? 'The text to insert after was not found in the page. Quote the page text exactly.'
          : 'The text to insert after occurs more than once. Quote more of it.',
      );
      expect(r.spy.methods()).toEqual(['readPage']);
      expect(r.activity.changed).toEqual([]);
    }
    expect([...repo.stored.keys()]).toEqual([]);
    expect(repo.page()).toBe('Step.\nStep.\n');
  });

  it('add_asset and create_diagram store exactly one file when the insertion point is found', async () => {
    const repo = repository('Intro.\n\nOutro.\n');
    const asset = await run('add_asset', { page: PAGE, name: 'a.png', data: 'AAAA', after: 'Intro.' }, { impl: repo.impl });
    expect(asset.isError).toBe(false);
    const diagram = await run('create_diagram', { page: PAGE, mermaid: 'graph TD; A-->B' }, { impl: repo.impl });
    expect(diagram.isError).toBe(false);
    expect([...repo.stored.keys()]).toEqual(['docs/guides/deploy/a.png', 'docs/guides/deploy/diagram.drawio.svg']);
    expect(repo.page()).toBe('Intro.\n\n![a](deploy/a.png)\n\nOutro.\n\n![Diagram](deploy/diagram.drawio.svg)\n');
    // Without insert, the page is not read before the file is stored.
    const only = await run('add_asset', { page: PAGE, name: 'b.png', data: 'AAAA', insert: false, after: 'Missing' }, { impl: repo.impl });
    expect(only.isError).toBe(false);
    expect(only.spy.methods()).toEqual(['addAsset']);
    expect(repo.stored.size).toBe(3);
  });

  it('replace_asset leaves draw.io diagrams to edit_diagram', async () => {
    for (const path of ['docs/a.drawio', 'docs/a.drawio.svg', 'docs/A.DRAWIO.PNG']) {
      const r = await run('replace_asset', { path, data: 'AAAA' });
      expect(r.text).toBe('Use edit_diagram to change a draw.io diagram.');
      expect(r.spy.calls).toEqual([]);
    }
  });

  it('delete_asset keeps an asset pages still use unless forced', async () => {
    const impl: Impl = { assetUsers: async () => ['docs/a.md', 'docs/b.md'], deleteAsset: async () => undefined };
    const kept = await run('delete_asset', { path: 'docs/x.png' }, { impl });
    expect(kept.text).toBe('docs/x.png is still used by docs/a.md, docs/b.md. Remove the references first, or pass force: true.');
    expect(kept.spy.methods()).toEqual(['assetUsers']);
    const forced = await run('delete_asset', { path: 'docs/x.png', force: true }, { impl });
    expect(forced.text).toBe('Deleted docs/x.png. Its references in docs/a.md, docs/b.md now point to a missing file. The user can undo it.');
    expect(forced.spy.methods()).toEqual(['assetUsers', 'deleteAsset']);
  });

  it('delete_page names the readable pages whose links now break, and counts the others', async () => {
    const r = await run(
      'delete_page',
      { path: PAGE },
      {
        impl: { deletePage: async () => ({ brokenLinks: ['docs/a.md', 'docs/internal/pay.md', 'src/x.md'] as RelPath[] }) },
      },
    );
    expect(r.text).toBe(
      `Deleted ${PAGE}. Links in docs/a.md and 2 other files now point to a missing page or image. The user can undo it, and nothing is committed until they commit.`,
    );
  });

  it('edit_diagram needs a draw.io path and exactly one kind of change', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ path: 'docs/a.png', xml: '<x/>' }, 'docs/a.png is not a draw.io diagram (.drawio, .drawio.svg, .drawio.png).'],
      [{ path: 'docs/a.drawio' }, 'Give xml, operations, mermaid or csv.'],
      [{ path: 'docs/a.drawio', xml: '<x/>', mermaid: 'graph TD' }, 'Give only one of xml, mermaid or csv.'],
      [{ path: 'docs/a.drawio', xml: '<x/>', operations: [{ op: 'delete', id: 'c1' }] }, 'Give either operations or new content, not both.'],
      [{ path: 'docs/a.drawio', operations: [{ op: 'add', id: 'c1' }] }, 'Operation add c1 needs cell.'],
    ];
    for (const [input, message] of cases) {
      const r = await run('edit_diagram', input);
      expect(r.text).toBe(message);
      expect(r.spy.calls).toEqual([]);
    }
  });

  it('edit_diagram passes the layout and the expected version on, and says whether the change is live', async () => {
    const changes: unknown[] = [];
    const impl: Impl = {
      editDiagram: async (_p, change, o) => (
        changes.push({ change, expectVersion: o.expectVersion }),
        { applied: 'file', changed: 2, removed: 1, version: 'v2', repaired: ['closed a tag'] }
      ),
    };
    const r = await run('edit_diagram', { path: 'docs/a.drawio', version: 'v1', mermaid: 'graph TD; A-->B', postLayout: 'elk' }, { impl });
    expect(changes).toEqual([{ change: { page: null, mermaid: 'graph TD; A-->B', layout: { postLayout: 'elk' } }, expectVersion: 'v1' }]);
    expect(r.text).toBe('Wrote docs/a.drawio: 2 shape(s) added or changed, 1 removed. Repaired: closed a tag. New version: v2');
  });

  it('create_diagram needs a source, and either a page or an exact .drawio path', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ page: PAGE }, 'Give xml, mermaid or csv.'],
      [{ xml: '<x/>' }, 'Give either page or path.'],
      [{ xml: '<x/>', page: PAGE, path: 'docs/a.drawio' }, 'Give either page or path.'],
      [{ xml: '<x/>', path: 'docs/a.svg' }, 'path must end in .drawio, .drawio.svg or .drawio.png.'],
      [{ csv: 'a,b', path: '.gitedit/a.drawio' }, 'The .gitedit folder holds GitEdit settings, which AI never changes.'],
    ];
    for (const [input, message] of cases) {
      const r = await run('create_diagram', input);
      expect(r.text).toBe(message);
      expect(r.spy.calls).toEqual([]);
    }
  });

  it('create_diagram at an exact path does not edit any page', async () => {
    const r = await run(
      'create_diagram',
      { path: 'docs/a.drawio', xml: '<mxGraphModel/>' },
      {
        impl: { createDiagram: async (target) => ({ path: (target as { path: RelPath }).path, markdown: '', notes: ['Laid out with ELK.'] }) },
      },
    );
    expect(r.text).toBe('Created docs/a.drawio. Laid out with ELK.');
    expect(r.spy.methods()).toEqual(['createDiagram']);
  });
});
