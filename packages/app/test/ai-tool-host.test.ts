import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitEditError, isGitEditError, ValueStore, type ErrorCode, type RelPath } from '@gitedit/platform';
import { createMockServices, type MockAppServices } from '../src/services/mock';
import { createMockAiEnvironment } from '../src/services/mock/ai';
import { checkAssetBytes, createToolHost, decodeText, MAX_ASSET_BYTES } from '../src/services/ai/toolHost';
import type { AiEnvironment, AiMedia } from '../src/services/ai/env';
import type { AppServices, ChecksState, ProblemView } from '../src/services/types';

/**
 * The tool host's reads and writes besides diagrams (FR-AI-17 to FR-AI-25, #188): which bytes an asset may have, what
 * a read returns for images, PDFs, text and binary files, and the refusals that keep a page, a folder page or a fix
 * from being changed. `runTool` has applied the scope policy before any call (see `packages/ai/test/run-gates.test.ts`);
 * these are the host's own checks.
 */
const DEPLOY = 'docs/guides/deploy.md' as RelPath;
const CHAT = { kind: 'chat' } as const;

let services: MockAppServices | null = null;
afterEach(() => {
  services?.dispose();
  services = null;
});

const bytes = (...b: number[]) => Uint8Array.from(b);
const utf8 = (t: string) => new TextEncoder().encode(t);
const PNG = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

async function rejection(p: Promise<unknown>): Promise<{ code: ErrorCode; message: string }> {
  try {
    await p;
  } catch (err) {
    if (isGitEditError(err)) return { code: err.code, message: err.message };
    throw err;
  }
  throw new Error('expected a rejection');
}

function refusal(fn: () => void): { code: ErrorCode; message: string } | null {
  try {
    fn();
    return null;
  } catch (err) {
    if (isGitEditError(err)) return { code: err.code, message: err.message };
    throw err;
  }
}

/**
 * A tool host over the mock services, with the repository's other files (`files`) and the media decoders as spies.
 * `services` changes what the host sees of the services (checks state, repository, compare).
 */
function setup(o: { files?: Record<string, Uint8Array>; services?: (s: MockAppServices) => Partial<Omit<AppServices, 'ai'>> } = {}) {
  const s = (services = createMockServices({ startWithRepository: true, latencyMs: 0 }));
  const files = new Map<string, Uint8Array>(Object.entries(o.files ?? {}));
  const replaced: string[] = [];
  const base = createMockAiEnvironment({
    latencyMs: 0,
    now: () => new Date(),
    pages: () => new Map(),
    files: () => [...files.keys()] as RelPath[],
    readFile: (p) => files.get(p) ?? null,
    headText: () => null,
    checkText: () => [],
    replaceFile: (p, b) => void (files.set(p, b), replaced.push(p)),
  }).env;
  const media = {
    image: vi.fn<AiMedia['image']>(async (_b, mime) => ({ mediaType: mime as 'image/png', data: 'AAAA', width: 4, height: 3 })),
    rasterizeSvg: vi.fn<AiMedia['rasterizeSvg']>(async () => ({ mediaType: 'image/png', data: 'AAAA' })),
    pdfText: vi.fn<AiMedia['pdfText']>(async () => 'PDF text'),
  };
  const env: AiEnvironment = { ...base, media, onError: vi.fn() };
  const overrides = o.services?.(s) ?? {};
  const host = createToolHost({
    services: () => ({ ...s, ...overrides }) as Omit<AppServices, 'ai'>,
    env,
    appState: () => Promise.reject(new Error('not used')),
    diagram: () => null,
    noteImages: () => {},
  });
  return { s, host, media, files, replaced };
}

describe('asset bytes the tools accept (FR-AI-25, #188)', () => {
  it('refuses an empty file and one over the size limit', () => {
    expect(refusal(() => checkAssetBytes('a.png', new Uint8Array(0)))).toEqual({ code: 'INVALID_ARGUMENT', message: 'The file is empty.' });
    const big = new Uint8Array(MAX_ASSET_BYTES + 1);
    big.set(PNG);
    expect(refusal(() => checkAssetBytes('a.png', big))).toEqual({ code: 'INVALID_ARGUMENT', message: 'The file is too large (20 MB, at most 20 MB).' });
    const limit = new Uint8Array(MAX_ASSET_BYTES);
    limit.set(PNG);
    expect(refusal(() => checkAssetBytes('a.png', limit))).toBeNull();
  });

  it('refuses bytes that do not match the file type, in any letter case of the extension', () => {
    const text = utf8('hello, this is not an image');
    for (const [name, label] of [
      ['a.png', 'PNG'],
      ['a.PNG', 'PNG'],
      ['a.jpg', 'JPEG'],
      ['a.jpeg', 'JPEG'],
      ['a.gif', 'GIF'],
      ['a.webp', 'WebP'],
      ['a.pdf', 'PDF'],
    ] as const)
      expect(refusal(() => checkAssetBytes(name, text))).toEqual({ code: 'INVALID_ARGUMENT', message: `The bytes are not a ${label} file.` });
    // A RIFF file that is not WebP (a WAV) is not taken for one.
    expect(refusal(() => checkAssetBytes('a.webp', bytes(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45)))?.message).toBe(
      'The bytes are not a WebP file.',
    );
  });

  it('accepts files whose bytes match their type, and other files as they are', () => {
    expect(refusal(() => checkAssetBytes('a.png', PNG))).toBeNull();
    expect(refusal(() => checkAssetBytes('a.jpg', bytes(0xff, 0xd8, 0xff, 0xe0)))).toBeNull();
    expect(refusal(() => checkAssetBytes('a.gif', utf8('GIF89a')))).toBeNull();
    expect(refusal(() => checkAssetBytes('a.webp', bytes(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50)))).toBeNull();
    expect(refusal(() => checkAssetBytes('a.pdf', utf8('%PDF-1.7')))).toBeNull();
    expect(refusal(() => checkAssetBytes('data.csv', utf8('a,b\n1,2')))).toBeNull();
  });

  it('takes only plain SVG: no scripts, event handlers, embedded HTML or files from other websites', () => {
    const svg = (inner: string, attrs = '') => utf8(`<svg xmlns="http://www.w3.org/2000/svg"${attrs}>${inner}</svg>`);
    expect(refusal(() => checkAssetBytes('a.svg', svg('<rect width="1" height="1"/><use href="#r"/>')))).toBeNull();
    expect(refusal(() => checkAssetBytes('a.svg', svg('<image href="data:image/png;base64,AAAA"/>')))).toBeNull();
    const notSvg = { code: 'INVALID_ARGUMENT', message: 'The bytes are not an SVG file.' };
    expect(refusal(() => checkAssetBytes('a.svg', utf8('<html><body>hi</body></html>')))).toEqual(notSvg);
    expect(refusal(() => checkAssetBytes('a.svg', bytes(0x3c, 0x73, 0x76, 0x67, 0x3e, 0)))).toEqual(notSvg);
    const active = 'The SVG has scripts, event handlers or embedded HTML, which GitEdit.md does not store.';
    for (const [inner, attrs] of [
      ['<script>alert(1)</script>', ''],
      ['<SCRIPT src="x.js"></SCRIPT>', ''],
      ['', ' onload="alert(1)"'],
      ['<rect onClick = "x()"/>', ''],
      ['<a href="javascript:alert(1)"><text>x</text></a>', ''],
      ['<foreignObject><div>x</div></foreignObject>', ''],
    ])
      expect(refusal(() => checkAssetBytes('a.svg', svg(inner!, attrs)))).toEqual({ code: 'INVALID_ARGUMENT', message: active });
    const external = 'The SVG loads files from other websites; embed them instead.';
    for (const inner of ['<image href="https://evil.example/x.png"/>', '<image xlink:href="http://e.example/a"/>', '<use href=" //cdn.example/s.svg#a"/>'])
      expect(refusal(() => checkAssetBytes('a.svg', svg(inner)))).toEqual({ code: 'INVALID_ARGUMENT', message: external });
  });

  it('decodes text as UTF-8 without BOM and with LF line ends, and tells binary from text', () => {
    expect(decodeText(utf8('\uFEFFa\r\nb\rc\n'))).toBe('a\nb\nc\n');
    expect(decodeText(bytes(0x61, 0x00, 0x62))).toBeNull();
    expect(decodeText(bytes(0xc3, 0x28))).toBeNull();
    expect(decodeText(utf8('Grüße'))).toBe('Grüße');
  });
});

describe('reads (FR-AI-17 to FR-AI-21, #188)', () => {
  it('read_page reads pages only, and says when a page is missing at a revision', async () => {
    const { host } = setup();
    expect(await rejection(host.readPage('docs/logo.png' as RelPath, { revision: null }))).toEqual({
      code: 'INVALID_ARGUMENT',
      message: 'docs/logo.png is not a page. Use read_asset for images, diagrams and other files.',
    });
    expect(await rejection(host.readPage(DEPLOY, { revision: 'feature/nope' }))).toEqual({
      code: 'NOT_FOUND',
      message: `${DEPLOY} does not exist at feature/nope.`,
    });
    const now = await host.readPage(DEPLOY, { revision: null });
    expect(now.text.length).toBeGreaterThan(0);
    expect(now.title).not.toMatch(/\.md$/);
    for (const call of [host.pageInfo('docs/a.png' as RelPath), host.validatePage('docs/a.png' as RelPath)])
      expect((await rejection(call)).code).toBe('INVALID_ARGUMENT');
  });

  it('read_asset scales images for the model, and says when one can not be decoded', async () => {
    const { host, media } = setup({ files: { 'docs/shot.png': PNG, 'docs/photo.JPG': bytes(0xff, 0xd8, 0xff) } });
    expect(await host.readAsset('docs/shot.png' as RelPath, { render: false })).toEqual({
      kind: 'image',
      image: { mediaType: 'image/png', data: 'AAAA' },
      width: 4,
      height: 3,
      size: PNG.length,
    });
    // Longest side for the model (FR-AI-19), the type from the extension in any case.
    expect(media.image).toHaveBeenCalledWith(PNG, 'image/png', 1568);
    media.image.mockResolvedValueOnce(null);
    expect(await host.readAsset('docs/photo.JPG' as RelPath, { render: false })).toEqual({ kind: 'unsupported', size: 3, type: 'image/jpeg' });
  });

  it('read_asset gives the text of a PDF, of a text file, and names what it can not read', async () => {
    const { host, media } = setup({
      files: {
        'docs/spec.pdf': utf8('%PDF-1.4'),
        'docs/scan.pdf': utf8('%PDF-1.4 scan'),
        'docs/data.csv': utf8('a,b\r\n1,2'),
        'docs/tool.exe': bytes(0x4d, 0x5a, 0, 0),
        'docs/blob': bytes(0, 1),
      },
    });
    expect(await host.readAsset('docs/spec.pdf' as RelPath, { render: false })).toEqual({ kind: 'text', text: 'PDF text' });
    media.pdfText.mockResolvedValueOnce(null);
    expect(await host.readAsset('docs/scan.pdf' as RelPath, { render: false })).toEqual({ kind: 'unsupported', size: 13, type: 'PDF without readable text' });
    expect(await host.readAsset('docs/data.csv' as RelPath, { render: false })).toEqual({ kind: 'text', text: 'a,b\n1,2' });
    expect(await host.readAsset('docs/tool.exe' as RelPath, { render: false })).toEqual({ kind: 'unsupported', size: 4, type: 'exe' });
    expect(await host.readAsset('docs/blob' as RelPath, { render: false })).toEqual({ kind: 'unsupported', size: 2, type: 'binary' });
    expect(media.image).not.toHaveBeenCalled();
  });

  it('read_file returns text, or says a file is binary without its bytes', async () => {
    const { host } = setup({ files: { 'src/app.ts': utf8('\uFEFFexport {};\r\n'), 'bin/tool': bytes(0x7f, 0x45, 0x4c, 0x46, 0) } });
    expect(await host.readFile('src/app.ts' as RelPath)).toEqual({ text: 'export {};\n' });
    expect(await host.readFile('bin/tool' as RelPath)).toEqual({ binary: true, size: 5 });
    expect((await rejection(host.readFile('src/missing.ts' as RelPath))).code).toBe('NOT_FOUND');
  });

  it('every read needs an open repository', async () => {
    const { host } = setup({ services: () => ({ repositories: { current: new ValueStore(null) } as unknown as AppServices['repositories'] }) });
    expect(await rejection(host.workspace())).toEqual({ code: 'NO_REPOSITORY', message: 'No repository is open in GitEdit.md.' });
  });

  it('get_workspace gives the absolute docs roots with the separators of the computer', async () => {
    const repo = (absPath: string, spaces: unknown[]) =>
      ({ current: new ValueStore({ displayName: 'acme/docs', absPath, docsRoot: 'docs', spaces }) }) as unknown as AppServices['repositories'];
    const win = setup({ services: () => ({ repositories: repo('C:\\repos\\acme', []) }) });
    expect((await win.host.workspace()).docsRoots).toEqual([{ name: 'Docs', root: 'docs', absPath: 'C:\\repos\\acme\\docs', active: true }]);
    win.s.dispose();
    const posix = setup({
      services: () => ({
        repositories: repo('/home/ann/acme', [
          { name: 'Guides', root: 'docs/guides', label: '', active: false },
          { name: 'Root', root: '', label: '', active: true },
        ]),
      }),
    });
    const ws = await posix.host.workspace();
    expect(ws.docsRoots).toEqual([
      { name: 'Guides', root: 'docs/guides', absPath: '/home/ann/acme/docs/guides', active: false },
      { name: 'Root', root: '', absPath: '/home/ann/acme', active: true },
    ]);
    expect(ws).toMatchObject({ name: 'acme/docs', absPath: '/home/ann/acme', merging: false });
  });

  it('diff says when a page is in neither version, and compares commits, the index and the working tree', async () => {
    const opened: unknown[] = [];
    const closed: string[] = [];
    const { host } = setup({
      services: () => ({
        compare: {
          open: async (r: unknown) => (opened.push(r), { id: 'c1', files: [{ path: DEPLOY, status: 'M' }] }),
          close: async (id: string) => void closed.push(id),
        } as unknown as AppServices['compare'],
      }),
    });
    expect(await rejection(host.diff({ path: 'docs/nope.md' as RelPath, from: 'HEAD', to: 'feature/x' }))).toEqual({
      code: 'NOT_FOUND',
      message: 'docs/nope.md exists in neither HEAD nor feature/x.',
    });
    // A page that is new in the working tree is all added.
    const page = await host.diff({ path: DEPLOY, from: 'feature/x', to: 'working' });
    expect(page.kind).toBe('page');
    expect(page.kind === 'page' && page.text).toMatch(/^\+/m);
    expect(await host.diff({ path: null, from: 'staged', to: 'worktree' })).toEqual({ kind: 'files', files: [{ path: DEPLOY, status: 'M' }] });
    await host.diff({ path: null, from: ' abc1234 ', to: ':' });
    await host.diff({ path: null, from: 'index', to: 'working' });
    expect(opened).toEqual([
      { base: { kind: 'staged' }, compare: { kind: 'workingTree' } },
      { base: { kind: 'commit', sha: 'abc1234' }, compare: { kind: 'staged' } },
      { base: { kind: 'staged' }, compare: { kind: 'workingTree' } },
    ]);
    expect(closed).toEqual(['c1', 'c1', 'c1']);
  });

  it('get_conventions reads the agent files, the terminology and the schema, and leaves out what it can not read', async () => {
    const { host } = setup({
      files: {
        'AGENTS.md': utf8('Write in British English.'),
        '.gitedit/checks.json': utf8(JSON.stringify({ terminology: [{ use: 'GitHub', avoid: ['Github', 'github'] }] })),
        '.gitedit/frontmatter.schema.json': utf8('{"type":"object"}'),
      },
      services: (s) => ({
        workspace: {
          ...s.workspace,
          tree: new ValueStore({ ...s.workspace.tree.get()!, agentFiles: [{ path: 'AGENTS.md' }, { path: 'docs/CLAUDE.md' }] }),
        } as unknown as AppServices['workspace'],
      }),
    });
    const c = await host.conventions();
    // docs/CLAUDE.md does not exist: left out, not an error.
    expect(c.agentFiles).toEqual([{ path: 'AGENTS.md', text: 'Write in British English.' }]);
    expect(c.terminology).toEqual([{ use: 'GitHub', avoid: ['Github', 'github'] }]);
    expect(c.frontMatterSchema).toBe('{"type":"object"}');
  });

  it('get_conventions does not parse a checks.json over the checks size limit', async () => {
    const huge = JSON.stringify({ terminology: [{ use: 'GitHub', avoid: ['Github'] }], pad: 'x'.repeat(1024 * 1024) });
    const { host } = setup({ files: { '.gitedit/checks.json': utf8(huge) } });
    expect((await host.conventions()).terminology).toEqual([]);
  });

  it('finds a page template by name in any case, by path or by file name', async () => {
    const { host } = setup({ files: { '.gitedit/templates/How-To.md': utf8('# {{title}}\n') } });
    for (const name of ['how-to', 'How-To', '.gitedit/templates/How-To.md', 'how-to.md']) expect(await host.pageTemplate(name)).toBe('# {{title}}\n');
    expect(await host.pageTemplate('rfc')).toBeNull();
  });
});

describe('writes the host refuses (FR-AI-22 to FR-AI-25, #188)', () => {
  it('replace_asset checks the bytes before it writes anything', async () => {
    const { host, files, replaced } = setup({ files: { 'docs/logo.png': PNG } });
    expect(await rejection(host.replaceAsset('docs/logo.png' as RelPath, utf8('<html>'), { caller: CHAT }))).toEqual({
      code: 'INVALID_ARGUMENT',
      message: 'The bytes are not a PNG file.',
    });
    expect(replaced).toEqual([]);
    expect(files.get('docs/logo.png')).toBe(PNG);
    const next = bytes(...PNG, 1, 2, 3);
    await host.replaceAsset('docs/logo.png' as RelPath, next, { caller: CHAT });
    expect(files.get('docs/logo.png')).toBe(next);
  });

  it('add_asset checks the bytes before it plans anything, and stores nothing the caller may not write', async () => {
    const { s, host } = setup();
    const plan = vi.spyOn(s.workspace, 'plan');
    expect((await rejection(host.addAsset(DEPLOY, { name: 'x.svg', bytes: utf8('<svg onload="x()"></svg>') }, { caller: CHAT }))).code).toBe(
      'INVALID_ARGUMENT',
    );
    expect(plan).not.toHaveBeenCalled();
    const discard = vi.spyOn(s.workspace, 'discardPlan');
    const apply = vi.spyOn(s.workspace, 'apply');
    const refused = await rejection(
      host.addAsset(
        DEPLOY,
        { name: 'x.png', bytes: PNG },
        {
          caller: CHAT,
          allow: (path) => {
            throw new GitEditError('PERMISSION_DENIED', `not ${path}`);
          },
        },
      ),
    );
    expect(refused.code).toBe('PERMISSION_DENIED');
    expect(apply).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledTimes(1);
    const added = await host.addAsset(DEPLOY, { name: 'x.png', bytes: PNG }, { caller: CHAT, allow: () => {} });
    expect(added.markdown).toContain('x.png');
  });

  it('move_page needs a .md target, and delete_page a page', async () => {
    const { host } = setup();
    expect(await rejection(host.movePage(DEPLOY, 'docs/guides/deploy.txt' as RelPath, { caller: CHAT }))).toEqual({
      code: 'INVALID_ARGUMENT',
      message: 'The new path of a page must end in .md.',
    });
    expect(await rejection(host.deletePage('docs/logo.png' as RelPath, { caller: CHAT }))).toEqual({
      code: 'INVALID_ARGUMENT',
      message: 'docs/logo.png is not a page; use delete_asset for other files.',
    });
    // Moving a page onto itself changes nothing.
    expect(await host.movePage(DEPLOY, DEPLOY, { caller: CHAT })).toEqual({ linksRewritten: 0, files: 0 });
  });

  it('move_asset and delete_asset leave the page of a folder alone', async () => {
    const { s, host } = setup();
    const folderPage = [...s.workspace.tree.get()!.nodes.values()].find((n) => n.kind === 'folderPage' && n.pagePath)!.pagePath!;
    expect(await rejection(host.moveAsset(folderPage, 'docs/elsewhere.md' as RelPath, { caller: CHAT }))).toEqual({
      code: 'INVALID_ARGUMENT',
      message: `${folderPage} is the page of a folder, not an asset.`,
    });
    expect(await rejection(host.deleteAsset(folderPage, { caller: CHAT }))).toEqual({
      code: 'INVALID_ARGUMENT',
      message: `${folderPage} is the page of a folder, not an asset; use delete_page.`,
    });
    expect(s.workspace.tree.get()!.nodes.size).toBeGreaterThan(0);
    expect([...s.workspace.tree.get()!.nodes.values()].some((n) => n.pagePath === folderPage)).toBe(true);
  });
});

describe('apply_fix (FR-AI-10, FR-AI-23, #188)', () => {
  function problem(o: Partial<ProblemView> = {}): ProblemView {
    return {
      id: 'p1',
      rule: 'spelling',
      category: 'spelling',
      severity: 'warning',
      page: DEPLOY,
      from: 0,
      to: 0,
      line: 1,
      column: 1,
      quote: { prefix: '', exact: '', suffix: '' },
      message: 'Unknown word.',
      fixes: [{ label: 'Insert a note', edits: [{ from: 0, to: 0, insert: 'NOTE ' }] }],
      actions: [],
      status: 'open',
      pageTitle: 'Deploy',
      ...o,
    } as ProblemView;
  }
  const withProblems = (problems: ProblemView[]) => (s: MockAppServices) => ({
    checks: { ...s.checks, state: new ValueStore({ ...s.checks.state.get(), problems } as ChecksState) } as AppServices['checks'],
  });

  it('refuses a problem that is unknown or outdated and a fix that is not offered, and changes nothing', async () => {
    const { s, host } = setup({ services: withProblems([problem(), problem({ id: 'p2', status: 'outdated' })]) });
    const before = await s.pages.markdown(DEPLOY);
    expect(await rejection(host.applyFix('nope', 0, { caller: CHAT }))).toEqual({
      code: 'NOT_FOUND',
      message: 'There is no problem nope. get_problems or validate_page list the current ones.',
    });
    expect(await rejection(host.applyFix('p2', 0, { caller: CHAT }))).toEqual({
      code: 'CONFLICT',
      message: 'The text of this problem changed since Checks ran. Use validate_page to check the page again.',
    });
    expect(await rejection(host.applyFix('p1', 3, { caller: CHAT }))).toEqual({ code: 'INVALID_ARGUMENT', message: 'Problem p1 has no fix 3.' });
    const denied = await rejection(
      host.applyFix('p1', 0, {
        caller: CHAT,
        allow: () => {
          throw new GitEditError('PERMISSION_DENIED', 'no');
        },
      }),
    );
    expect(denied.code).toBe('PERMISSION_DENIED');
    expect(await s.pages.markdown(DEPLOY)).toBe(before);
  });

  it('writes the fix to the page', async () => {
    const { s, host } = setup({ services: withProblems([problem()]) });
    const before = await s.pages.markdown(DEPLOY);
    expect(await host.applyFix('p1', 0, { caller: CHAT, allow: () => {} })).toEqual({ path: DEPLOY });
    expect(await s.pages.markdown(DEPLOY)).toBe(`NOTE ${before}`);
  });

  it('get_problems words the scope of the last run and marks outdated problems', async () => {
    const run = (scope: unknown) => (s: MockAppServices) => ({
      checks: {
        ...s.checks,
        state: new ValueStore({
          ...s.checks.state.get(),
          stale: true,
          lastRun: { finishedAt: null, scope },
          problems: [problem({ status: 'outdated' })],
        } as unknown as ChecksState),
      } as AppServices['checks'],
    });
    const page = await setup({ services: run({ kind: 'page', path: DEPLOY }) }).host.problems({ path: DEPLOY });
    expect(page).toMatchObject({
      lastRun: { finishedAt: null, scope: `the page ${DEPLOY}` },
      stale: true,
      problems: [{ id: 'p1', outdated: true, fixes: ['Insert a note'] }],
    });
    services?.dispose();
    expect((await setup({ services: run({ kind: 'branch' }) }).host.problems({ path: null })).lastRun?.scope).toBe('the pages changed on this branch');
    services?.dispose();
    const all = await setup({ services: run({ kind: 'all' }) }).host.problems({ path: 'docs/other.md' as RelPath });
    expect(all.lastRun?.scope).toBe('all pages');
    expect(all.problems).toEqual([]);
  });
});
