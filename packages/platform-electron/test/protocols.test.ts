import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildRendererCsp, TRUSTED_TYPES_POLICIES } from '../src/index';
import {
  ASSET_CSP,
  assetMimeFor,
  createAppHandler,
  createAssetHandler,
  createDrawioHandler,
  createRenderHandler,
  isRequestAllowed,
  parseAssetUrl,
  parseRange,
  type AssetSource,
} from '../src/main/protocols';

const enc = (s: string) => new TextEncoder().encode(s);

/** The URL `@gitedit/render` `gitEditAssetUrl` builds (kept inline: platform-electron does not depend on render). */
function assetUrl(repoId: string, rev: string | null, path: string): string {
  const encoded = path
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/');
  return `gitedit-asset://${encodeURIComponent(repoId)}/${rev === null ? 'worktree' : encodeURIComponent(rev)}/${encoded}`;
}

describe('parseAssetUrl', () => {
  it('round-trips the render package URL format, including revisions with slashes and non-ASCII names', () => {
    expect(parseAssetUrl(assetUrl('abc123', null, 'docs/guides/deploy.assets/pipeline.svg'))).toEqual({
      repoId: 'abc123',
      rev: 'worktree',
      path: 'docs/guides/deploy.assets/pipeline.svg',
    });
    expect(parseAssetUrl(assetUrl('abc123', 'docs/rewrite', 'docs/a b/Übersicht #1.png'))).toEqual({
      repoId: 'abc123',
      rev: 'docs/rewrite',
      path: 'docs/a b/Übersicht #1.png',
    });
    expect(parseAssetUrl(assetUrl('abc123', 'HEAD~2', 'x.png'))?.rev).toBe('HEAD~2');
  });

  it('accepts the cache-busting version token the app adds after a diagram save (FR-DIO-05)', () => {
    expect(parseAssetUrl('gitedit-asset://abc123/worktree/docs/a.drawio.svg?v=3f2a')).toEqual({ repoId: 'abc123', rev: 'worktree', path: 'docs/a.drawio.svg' });
  });

  it.each([
    ['dot segments', 'gitedit-asset://abc/worktree/docs/../../etc/passwd'],
    ['encoded dot segments', 'gitedit-asset://abc/worktree/docs/%2e%2e/%2e%2e/x.png'],
    ['encoded slash in a path segment', 'gitedit-asset://abc/worktree/docs%2F..%2Fx.png'],
    ['backslashes', 'gitedit-asset://abc/worktree/docs%5C..%5Cx.png'],
    ['the git dir', 'gitedit-asset://abc/worktree/.git/config'],
    ['the git dir (case)', 'gitedit-asset://abc/HEAD/.GIT/config'],
    ['NUL', 'gitedit-asset://abc/worktree/a%00.png'],
    ['an option-like revision', 'gitedit-asset://abc/--output%3Dx/a.png'],
    ['a range revision', 'gitedit-asset://abc/main..x/a.png'],
    ['a query', 'gitedit-asset://abc/worktree/a.png?x=1'],
    ['a version token with other parameters', 'gitedit-asset://abc/worktree/a.png?v=1&x=2'],
    ['a missing path', 'gitedit-asset://abc/worktree'],
    ['another scheme', 'https://abc/worktree/a.png'],
    ['a bad repo id', 'gitedit-asset://ab_c/worktree/a.png'],
  ])('rejects %s', (_name, url) => {
    expect(parseAssetUrl(url)).toBeNull();
  });
});

describe('gitedit-asset handler', () => {
  const files = new Map<string, Uint8Array>([
    ['worktree:docs/a.png', enc('PNGDATA0123456789')],
    ['worktree:docs/d.svg', enc('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')],
    ['worktree:docs/page.html', enc('<script>alert(1)</script>')],
    ['0123456789abcdef0123456789abcdef01234567:docs/a.png', enc('OLD')],
  ]);
  const seen: string[] = [];
  const source: AssetSource = async (req) => {
    seen.push(`${req.repoId}|${req.rev}|${req.path}`);
    const bytes = files.get(`${req.rev}:${req.path}`);
    return bytes ? { bytes, oid: req.rev === 'worktree' ? null : 'b0b' } : null;
  };
  const handler = createAssetHandler(source);
  const get = (url: string, headers: Record<string, string> = {}) => handler(new Request(url, { headers }));

  it('serves working-tree files and blobs at a revision with MIME by extension and a locked-down CSP', async () => {
    const r = await get(assetUrl('r1', null, 'docs/a.png'));
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('image/png');
    expect(r.headers.get('content-security-policy')).toBe(ASSET_CSP);
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('cache-control')).toBe('no-cache');
    expect(new TextDecoder().decode(await r.arrayBuffer())).toBe('PNGDATA0123456789');

    const old = await get(assetUrl('r1', '0123456789abcdef0123456789abcdef01234567', 'docs/a.png'));
    expect(new TextDecoder().decode(await old.arrayBuffer())).toBe('OLD');
    expect(old.headers.get('cache-control')).toContain('immutable');
    expect(old.headers.get('etag')).toBe('"b0b"');
  });

  it('serves SVG only as an image', async () => {
    const img = await get(assetUrl('r1', null, 'docs/d.svg'), { 'sec-fetch-dest': 'image' });
    expect(img.status).toBe(200);
    expect(img.headers.get('content-type')).toBe('image/svg+xml');
    expect(img.headers.get('content-security-policy')).toContain('sandbox');
    for (const dest of ['document', 'iframe', 'object', 'embed', 'script']) {
      expect((await get(assetUrl('r1', null, 'docs/d.svg'), { 'sec-fetch-dest': dest })).status).toBe(403);
    }
  });

  it('never serves repository HTML or scripts as documents', async () => {
    const r = await get(assetUrl('r1', null, 'docs/page.html'));
    expect(r.headers.get('content-type')).toBe('application/octet-stream');
    expect((await get(assetUrl('r1', null, 'docs/page.html'), { 'sec-fetch-dest': 'document' })).status).toBe(403);
    expect(assetMimeFor('x.js')).toBe('application/octet-stream');
    expect(assetMimeFor('diagram.drawio.svg')).toBe('image/svg+xml');
  });

  it('answers 403 for escaping paths without asking the source, 404 for missing files, 405 for writes', async () => {
    const before = seen.length;
    expect((await get('gitedit-asset://r1/worktree/.git/config')).status).toBe(403);
    expect((await get('gitedit-asset://r1/worktree/docs/%2e%2e/%2e%2e/x')).status).toBe(403);
    expect(seen.length).toBe(before);
    expect((await get(assetUrl('r1', null, 'docs/missing.png'))).status).toBe(404);
    expect((await handler(new Request(assetUrl('r1', null, 'docs/a.png'), { method: 'POST', body: 'x' }))).status).toBe(405);
  });

  it('turns source failures into 404 and answers 501 without a source', async () => {
    const failing = createAssetHandler(async () => {
      throw new Error('host gone');
    });
    expect((await failing(new Request(assetUrl('r1', null, 'a.png')))).status).toBe(404);
    expect((await createAssetHandler(undefined)(new Request(assetUrl('r1', null, 'a.png')))).status).toBe(501);
  });

  it('supports single byte ranges (video seeking)', async () => {
    const r = await get(assetUrl('r1', null, 'docs/a.png'), { range: 'bytes=3-6' });
    expect(r.status).toBe(206);
    expect(r.headers.get('content-range')).toBe('bytes 3-6/17');
    expect(new TextDecoder().decode(await r.arrayBuffer())).toBe('DATA');
    expect((await get(assetUrl('r1', null, 'docs/a.png'), { range: 'bytes=99-' })).status).toBe(416);
    expect(parseRange('bytes=-4', 17)).toEqual({ start: 13, end: 16 });
    expect(parseRange('bytes=5-', 17)).toEqual({ start: 5, end: 16 });
    expect(parseRange('items=1-2', 17)).toBeNull();
  });
});

describe('app:// and gitedit-render:// handlers', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'gepe-'));
    await mkdir(join(dir, 'app/assets'), { recursive: true });
    await mkdir(join(dir, 'sandbox/assets'), { recursive: true });
    await writeFile(join(dir, 'app/index.html'), '<!doctype html><div id="root"></div>');
    await writeFile(join(dir, 'app/assets/x.js'), 'export {}');
    await writeFile(join(dir, 'sandbox/index.html'), '<!doctype html><script type="module" src="./assets/m.js"></script>');
    await writeFile(join(dir, 'sandbox/assets/m.js'), 'export {}');
    await writeFile(join(dir, 'secret.txt'), 'secret');
    await mkdir(join(dir, 'drawio/js'), { recursive: true });
    await writeFile(join(dir, 'drawio/gitedit.html'), '<!doctype html><script src="js/app.min.js"></script>');
    await writeFile(join(dir, 'drawio/js/app.min.js'), 'var x');
    await writeFile(join(dir, 'drawio/.gitedit-manifest.json'), '{}');
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('serves the renderer with the CSP on HTML only and refuses escapes', async () => {
    const csp = buildRendererCsp({ dev: false });
    const app = createAppHandler(join(dir, 'app'), csp);
    const html = await app(new Request('app://gitedit/index.html'));
    expect(html.headers.get('content-security-policy')).toBe(csp);
    const js = await app(new Request('app://gitedit/assets/x.js'));
    expect(js.headers.get('content-type')).toContain('text/javascript');
    expect(js.headers.get('content-security-policy')).toBeNull();
    expect((await app(new Request('app://gitedit/%2e%2e/secret.txt'))).status).not.toBe(200);
    expect((await app(new Request('app://other/index.html'))).status).toBe(404);
    expect((await app(new Request('app://gitedit/deep/route'))).headers.get('content-security-policy')).toBe(csp);
  });

  it('serves the pinned draw.io webapp with the draw.io CSP only (FR-DIO-08)', async () => {
    const drawio = createDrawioHandler({ webappDir: join(dir, 'drawio'), version: '31.5.3', appOrigins: ['app://gitedit'] });
    const page = await drawio(new Request('gitedit-drawio://app/31.5.3/gitedit.html?embed=1&proto=json'));
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');
    const csp = page.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).not.toMatch(/https?:/);
    expect(csp).toContain('frame-ancestors app://gitedit');
    expect((await drawio(new Request('gitedit-drawio://app/31.5.3/js/app.min.js'))).headers.get('content-security-policy')).toBe(csp);
    expect((await drawio(new Request('gitedit-drawio://app/31.5.2/gitedit.html'))).status).toBe(404);
    expect((await drawio(new Request('gitedit-drawio://other/31.5.3/gitedit.html'))).status).toBe(404);
    // The hidden render instance's own host (its own process, D-36): the same files with the same CSP.
    const rendered = await drawio(new Request('gitedit-drawio://render/31.5.3/gitedit.html?embed=1&proto=json'));
    expect(rendered.status).toBe(200);
    expect(await rendered.text()).toBe(await (await drawio(new Request('gitedit-drawio://app/31.5.3/gitedit.html'))).text());
    expect(rendered.headers.get('content-security-policy')).toBe(csp);
    expect((await drawio(new Request('gitedit-drawio://render/31.5.2/gitedit.html'))).status).toBe(404);
    expect((await drawio(new Request('gitedit-drawio://render/31.5.3/.gitedit-manifest.json'))).status).toBe(403);
    expect((await drawio(new Request('gitedit-drawio://app/31.5.3/%2e%2e/secret.txt'))).status).not.toBe(200);
    expect((await drawio(new Request('gitedit-drawio://app/31.5.3/.gitedit-manifest.json'))).status).toBe(403);
    expect((await drawio(new Request('gitedit-drawio://app/31.5.3/missing.js'))).status).toBe(404);
    expect((await drawio(new Request('gitedit-drawio://app/31.5.3/gitedit.html', { method: 'POST' }))).status).toBe(405);
    const placeholder = createDrawioHandler({ version: '31.5.3', appOrigins: ['app://gitedit'] });
    expect(await (await placeholder(new Request('gitedit-drawio://app/31.5.3/gitedit.html'))).text()).toContain('was not fetched');
  });

  it('serves the built Mermaid sandbox with the sandbox CSP (no network, framed by the app only)', async () => {
    const render = createRenderHandler({ sandboxDir: join(dir, 'sandbox'), appOrigins: ['app://gitedit'] });
    const page = await render(new Request('gitedit-render://mermaid/index.html'));
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('assets/m.js');
    const csp = page.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain('frame-ancestors app://gitedit');
    expect((await render(new Request('gitedit-render://mermaid/assets/m.js'))).headers.get('content-security-policy')).toBe(csp);
    expect((await render(new Request('gitedit-render://mermaid/%2e%2e/secret.txt'))).status).not.toBe(200);
    expect((await render(new Request('gitedit-render://other/index.html'))).status).toBe(404);
    const placeholder = createRenderHandler({ appOrigins: ['app://gitedit'] });
    expect(await (await placeholder(new Request('gitedit-render://mermaid/index.html'))).text()).toContain('not built');
  });

  it('serves the Word and PowerPoint viewer on its own host with a CSP without network (D-40)', async () => {
    const render = createRenderHandler({ sandboxDir: join(dir, 'sandbox'), officeDir: join(dir, 'sandbox'), appOrigins: ['app://gitedit'] });
    const page = await render(new Request('gitedit-render://office/index.html'));
    expect(page.status).toBe(200);
    const csp = page.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("img-src 'self' data: blob:");
    expect(csp).not.toMatch(/https?:/);
    expect(csp).toContain('frame-ancestors app://gitedit');
    expect(csp).not.toBe((await render(new Request('gitedit-render://mermaid/index.html'))).headers.get('content-security-policy'));
    expect((await render(new Request('gitedit-render://office/%2e%2e/secret.txt'))).status).not.toBe(200);
    const placeholder = createRenderHandler({ appOrigins: ['app://gitedit'] });
    expect(await (await placeholder(new Request('gitedit-render://office/index.html'))).text()).toContain('Word and PowerPoint viewer was not built');
  });
});

describe('renderer CSP', () => {
  it('allows exactly the Trusted Types policies the bundle creates', () => {
    const csp = buildRendererCsp({ dev: false });
    expect(csp).toContain(`trusted-types ${TRUSTED_TYPES_POLICIES.join(' ')}`);
    expect(TRUSTED_TYPES_POLICIES).toEqual(expect.arrayContaining(['gitedit-html', 'gitedit-worker', 'ProseMirrorClipboard']));
    expect(csp).not.toContain("'allow-duplicates'");
    expect(csp).toContain(`connect-src 'self' gitedit-asset:`);
  });
});

describe('network policy (NFR-08)', () => {
  it('blocks every network request from sandbox frames', () => {
    const fromSandbox = (url: string, resourceType = 'xhr') => isRequestAllowed({ url, frameOrigin: 'gitedit-render://mermaid', resourceType });
    expect(fromSandbox('gitedit-render://mermaid/assets/m.js', 'script')).toBe(true);
    expect(fromSandbox('data:image/png;base64,AAAA', 'image')).toBe(true);
    expect(fromSandbox('https://example.com/x.png', 'image')).toBe(false);
    expect(fromSandbox('https://example.com/')).toBe(false);
    expect(fromSandbox('app://gitedit/index.html')).toBe(false);
    expect(fromSandbox('gitedit-asset://r/worktree/a.png', 'image')).toBe(false);
    expect(fromSandbox('gitedit-drawio://app/x')).toBe(false);
    // The render instance's frame (own host) reaches its own scheme only, like the editor's.
    const fromRender = (url: string) => isRequestAllowed({ url, frameOrigin: 'gitedit-drawio://render', resourceType: 'xhr' });
    expect(fromRender('gitedit-drawio://render/31.5.3/js/app.min.js')).toBe(true);
    expect(fromRender('https://app.diagrams.net/')).toBe(false);
  });

  it('lets the app load its schemes and remote images only', () => {
    const fromApp = (url: string, resourceType: string) => isRequestAllowed({ url, frameOrigin: 'app://gitedit', resourceType });
    expect(fromApp('app://gitedit/assets/x.js', 'script')).toBe(true);
    expect(fromApp('gitedit-asset://r/worktree/a.png', 'image')).toBe(true);
    expect(fromApp('https://avatars.githubusercontent.com/u/1', 'image')).toBe(true);
    expect(fromApp('https://api.github.com/', 'xhr')).toBe(false);
    expect(fromApp('http://example.com/a.png', 'image')).toBe(false);
    expect(
      isRequestAllowed(
        { url: 'http://localhost:5318/src/main.tsx', frameOrigin: 'http://localhost:5318', resourceType: 'script' },
        { devOrigin: 'http://localhost:5318' },
      ),
    ).toBe(true);
    expect(
      isRequestAllowed(
        { url: 'ws://localhost:5318/', frameOrigin: 'http://localhost:5318', resourceType: 'websocket' },
        { devOrigin: 'http://localhost:5318' },
      ),
    ).toBe(true);
  });
});
