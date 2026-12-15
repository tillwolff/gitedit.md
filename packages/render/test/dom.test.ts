// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  commitBlocks,
  attachDiagramZoom,
  htmlPolicy,
  HTML_POLICY_NAME,
  purifySvg,
  purifyToFragment,
  findAnchorTarget,
  anchorId,
  formatZoom,
  applyRemoteImages,
  holdRemoteImages,
  isOwnOriginImageUrl,
  isRemoteImageUrl,
  LOAD_ALL_IMAGES_LABEL,
  placeholderOf,
  placeLoadAll,
  REMOTE_IMAGE_CLASS,
  remoteImageHost,
  remoteImageTexts,
  type RemoteImageGate,
} from '../src/dom/index';
import type { MermaidRenderer, RenderedBlock, RenderResult } from '../src/index';
import { renderer } from './helpers';

const PAGE = `# Title

Intro with [setup](setup.md), [site](https://example.com) and [down](#steps).

\`\`\`bash
git push origin v2.14.0
\`\`\`

## Steps

\`\`\`mermaid
flowchart LR
  a[A] --> b[B]
\`\`\`

Last paragraph.
`;

async function render(text = PAGE): Promise<RenderResult> {
  return renderer().render({ path: 'docs/guides/page.md', text, rev: null, theme: 'light' });
}

function fakeMermaid(o: { error?: boolean } = {}): MermaidRenderer & { calls: { theme: string; startLine: number }[] } {
  const calls: { theme: string; startLine: number }[] = [];
  return {
    calls,
    async render(req) {
      calls.push({ theme: req.theme, startLine: req.startLine });
      if (o.error) return { width: 0, height: 0, ariaLabel: 'x', error: { message: 'Unexpected end of diagram.', line: req.startLine + 1, diagramLine: 2 } };
      return {
        svg: '<svg viewBox="0 0 628 170" width="100%"><rect width="10" height="10"/></svg>',
        width: 628,
        height: 170,
        ariaLabel: 'Flowchart: A, then B.',
      };
    },
  };
}

let container: HTMLElement;
beforeEach(() => {
  container = document.createElement('div');
  container.className = 'ge-markdown';
  document.body.append(container);
});
afterEach(() => {
  container.remove();
  document.body.replaceChildren();
});

describe('Trusted Types policy (IMPLEMENTATION 3.11)', () => {
  it('creates the gitedit-html policy exactly once and returns plain strings without Trusted Types', () => {
    const key = Symbol.for('gitedit.render.htmlPolicy');
    const g = globalThis as unknown as Record<symbol, unknown> & { trustedTypes?: unknown };
    const saved = g[key];
    delete g[key];
    const createPolicy = vi.fn((_name: string, rules: { createHTML: (s: string) => string }) => ({
      createHTML: (s: string) => ({ trusted: rules.createHTML(s) }),
      createScriptURL: () => '',
    }));
    g.trustedTypes = { createPolicy };
    try {
      const p = htmlPolicy();
      expect(htmlPolicy()).toBe(p);
      expect(createPolicy).toHaveBeenCalledTimes(1);
      expect(createPolicy.mock.calls[0]![0]).toBe(HTML_POLICY_NAME);
      expect(p.createHTML('<b>x</b>')).toEqual({ trusted: '<b>x</b>' });
      expect(p.trustedTypesPolicy).not.toBeNull();
    } finally {
      delete g.trustedTypes;
      delete g[key];
      if (saved) g[key] = saved;
    }
    expect(htmlPolicy().createHTML('<i>y</i>')).toBe('<i>y</i>');
  });
});

describe('commitBlocks (keyed DOM commit, NFR-03)', () => {
  it('creates one wrapper per block with offsets, and reuses unchanged blocks on re-commit', async () => {
    const a = await render();
    const handle = commitBlocks(container, a, { sync: true });
    const wrappers = [...container.children] as HTMLElement[];
    expect(wrappers).toHaveLength(a.blocks.length);
    expect(wrappers.map((w) => w.dataset['blockKey'])).toEqual(a.blocks.map((b) => b.key));
    expect(wrappers[0]!.dataset['srcFrom']).toBe('0');
    expect(wrappers.every((w) => w.classList.contains('ge-block'))).toBe(true);
    expect(container.querySelector('h1')?.id).toBe('user-content-title');

    const b = await render(PAGE.replace('Intro with', 'An intro with'));
    expect(commitBlocks(container, b, { sync: true })).toBe(handle);
    const after = [...container.children] as HTMLElement[];
    expect(after).toHaveLength(b.blocks.length);
    expect(after[0]).toBe(wrappers[0]); // heading untouched
    expect(after[1]).not.toBe(wrappers[1]); // edited paragraph replaced
    expect(after[2]).toBe(wrappers[2]); // code block reused, offsets shifted in place
    expect(Number(after[2]!.dataset['srcFrom'])).toBe(b.blocks[2]!.from);
    const pre = after[2]!.querySelector<HTMLElement>('[data-src-from]')!;
    expect(Number(pre.dataset['srcFrom'])).toBe(b.blocks[2]!.from);
    expect(handle.elementFor(b.blocks[3]!.key)).toBe(after[3]);
    // Offsets map to the innermost element.
    expect(handle.elementAtOffset(b.blocks[1]!.from + 3)?.tagName).toBe('P');
    handle.dispose();
    expect(container.children).toHaveLength(0);
  });

  it('routes link clicks: anchors scroll, everything else goes to onNavigate', async () => {
    const onNavigate = vi.fn();
    const onAnchor = vi.fn();
    const scrolled: string[] = [];
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.id);
    };
    commitBlocks(container, await render(), { sync: true, onNavigate, onAnchor });
    const links = [...container.querySelectorAll<HTMLAnchorElement>('p a')];
    links[0]!.click();
    expect(onNavigate).toHaveBeenLastCalledWith('setup.md', 'internal-page', 'docs/guides/setup.md', expect.anything());
    links[1]!.click();
    expect(onNavigate).toHaveBeenLastCalledWith('https://example.com', 'external', null, expect.anything());
    links[2]!.click();
    expect(onNavigate).toHaveBeenCalledTimes(2);
    expect(scrolled).toContain('user-content-steps');
    expect(onAnchor).toHaveBeenCalledWith('steps');
  });

  it('copies code with the Copy button and confirms', async () => {
    const copyText = vi.fn(async () => undefined);
    commitBlocks(container, await render(), { sync: true, copyText });
    const button = container.querySelector<HTMLButtonElement>('.ge-code__copy')!;
    expect(button.getAttribute('aria-label')).toBe('Copy code');
    button.click();
    await vi.waitFor(() => expect(copyText).toHaveBeenCalledWith('git push origin v2.14.0'));
    await vi.waitFor(() => expect(button.textContent).toContain('Copied'));
  });

  it("opens a diagram's link as an external link, never in the app's own tab (F58 security review, part 2)", async () => {
    const onNavigate = vi.fn();
    const mermaid: MermaidRenderer = {
      async render() {
        // As the renderer host hands it over: sanitized, its link parked.
        const svg = purifySvg('<svg viewBox="0 0 10 10"><a href="https://example.com/docs"><text>Docs</text></a><rect width="1" height="1"/></svg>');
        return { svg, width: 10, height: 10, ariaLabel: 'Flowchart' };
      },
    };
    commitBlocks(container, await render(), { sync: true, mermaid, theme: 'light', onNavigate });
    const figure = container.querySelector<HTMLElement>('figure.ge-mermaid')!;
    await vi.waitFor(() => expect(figure.classList.contains('ge-mermaid--ready')).toBe(true));
    const root = figure.querySelector<HTMLElement>('.ge-mermaid__canvas')!.shadowRoot!;
    const click = () => new MouseEvent('click', { bubbles: true, composed: true, cancelable: true, button: 0 });
    const onLink = click();
    root.querySelector('text')!.dispatchEvent(onLink);
    expect(onLink.defaultPrevented).toBe(true);
    expect(onNavigate).toHaveBeenLastCalledWith('https://example.com/docs', 'external', null, expect.anything());
    // Elsewhere in the diagram nothing happens.
    root.querySelector('rect')!.dispatchEvent(click());
    expect(onNavigate).toHaveBeenCalledTimes(1);
    // Enter on the focused link opens it too.
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true, cancelable: true });
    root.querySelector('a')!.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(onNavigate).toHaveBeenCalledTimes(2);
    expect(onNavigate).toHaveBeenLastCalledWith('https://example.com/docs', 'external', null);
  });

  it('mounts Mermaid figures with the zoom toolbar and the SVG in a shadow root; follows the theme', async () => {
    const mermaid = fakeMermaid();
    const handle = commitBlocks(container, await render(), { sync: true, mermaid, theme: 'light' });
    const figure = container.querySelector<HTMLElement>('figure.ge-mermaid')!;
    await vi.waitFor(() => expect(figure.classList.contains('ge-mermaid--ready')).toBe(true));
    expect(mermaid.calls[0]).toEqual({ theme: 'light', startLine: 12 });
    const toolbar = figure.querySelector('[role="toolbar"]')!;
    expect(toolbar.getAttribute('aria-label')).toBe('Diagram zoom');
    expect([...toolbar.querySelectorAll('button')].map((b) => [b.getAttribute('aria-label'), b.dataset['hint']])).toEqual([
      ['Zoom out', 'Press to zoom out'],
      ['Zoom in', 'Press to zoom in'],
      ['Fit to width', 'Press to fit the diagram to the width'],
      ['Open full screen', 'Press to open the diagram full screen'],
    ]);
    expect(toolbar.querySelector('.ge-mermaid__readout')?.textContent).toBe('100%');
    const canvas = figure.querySelector<HTMLElement>('.ge-mermaid__canvas')!;
    expect(canvas.getAttribute('role')).toBe('img');
    expect(canvas.getAttribute('aria-label')).toBe('Flowchart: A, then B.');
    expect(canvas.shadowRoot?.querySelector('svg')?.getAttribute('width')).toBe('628');
    expect(figure.querySelector('figcaption')?.textContent).toMatch(/drag to pan/);
    handle.setTheme('dark');
    await vi.waitFor(() => expect(mermaid.calls.at(-1)?.theme).toBe('dark'));
    // Full screen overlay, Escape closes it.
    toolbar.querySelector<HTMLButtonElement>('[aria-label="Open full screen"]')!.click();
    const overlay = document.querySelector<HTMLElement>('.ge-mermaid-overlay')!;
    expect(overlay.getAttribute('role')).toBe('dialog');
    expect(overlay.querySelector('[aria-label="Close full screen"]')).not.toBeNull();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(document.querySelector('.ge-mermaid-overlay')).toBeNull();
  });

  it('shows Mermaid syntax errors inline with the page line', async () => {
    commitBlocks(container, await render(), { sync: true, mermaid: fakeMermaid({ error: true }) });
    const figure = container.querySelector<HTMLElement>('figure.ge-mermaid')!;
    await vi.waitFor(() => expect(figure.classList.contains('ge-mermaid--error')).toBe(true));
    expect(figure.querySelector('.ge-mermaid__error')?.textContent).toBe('Line 13: Unexpected end of diagram.');
    expect(figure.querySelector<HTMLElement>('.ge-mermaid__source')!.hidden).toBe(false);
  });

  it('runs DOMPurify over blocks with raw HTML (second pass)', () => {
    const forged: RenderedBlock = {
      key: 'k',
      kind: 'html',
      from: 0,
      to: 10,
      html: '<div><img src="x" onerror="alert(1)"><a href="javascript:alert(1)">x</a><img src="gitedit-asset://r/worktree/a.png"></div>',
      rawHtml: true,
    };
    commitBlocks(
      container,
      { path: 'a.md', title: 'a', blocks: [forged], outline: [], frontMatter: null, links: [], diagnostics: [], durationMs: 0 },
      { sync: true },
    );
    const html = container.innerHTML;
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('gitedit-asset://r/worktree/a.png');
    expect(purifyToFragment('<p>ok</p><script>x()</script>').querySelector('script')).toBeNull();
  });

  it('settles an anchor scroll on the heading as it is after a commit that replaced its block', async () => {
    // Regression: the second scroll (after layout) went to the replaced, detached heading, so a link to a heading on
    // another page opened that page at the top.
    const res = await render('# Page\n\nIntro.\n\n## Deploy steps\n\nStep one.');
    const scrolled: { id: string; connected: boolean }[] = [];
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push({ id: this.id, connected: this.isConnected });
    };
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => setTimeout(() => cb(0), 0) as unknown as number);
    try {
      const handle = commitBlocks(container, res, { sync: true });
      expect(handle.scrollToAnchor('#deploy-steps')).toBe(true);
      // The page view is read again at once: the blocks are replaced before the next frames.
      commitBlocks(container, { ...res, blocks: res.blocks.map((b) => ({ ...b, key: `${b.key}-2` })) }, { sync: true });
      await new Promise((r) => setTimeout(r, 100));
      expect(scrolled).toHaveLength(2);
      expect(scrolled.at(-1)).toEqual({ id: 'user-content-deploy-steps', connected: true });
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
      raf.mockRestore();
    }
  });

  it('fills off-screen blocks in idle slices and renders the anchor target first', async () => {
    const text = Array.from({ length: 60 }, (_, i) => `## Section ${i}\n\nParagraph ${i}.`).join('\n\n');
    const res = await render(text);
    const rect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = () => ({
      top: 10_000,
      bottom: 10_100,
      left: 0,
      right: 0,
      width: 0,
      height: 100,
      x: 0,
      y: 10_000,
      toJSON: () => ({}),
    });
    const scrolled: string[] = [];
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this.id);
    };
    try {
      const handle = commitBlocks(container, res, {});
      const empty = () => [...container.children].filter((c) => c.childElementCount === 0).length;
      expect(empty()).toBe(res.blocks.length);
      expect(handle.scrollToAnchor('#section-40')).toBe(true);
      expect(scrolled).toEqual(['user-content-section-40']);
      expect(empty()).toBe(res.blocks.length - 81);
      await handle.settled;
      expect(empty()).toBe(0);
      expect(handle.scrollToAnchor('nope')).toBe(false);
    } finally {
      HTMLElement.prototype.getBoundingClientRect = rect;
    }
  });
});

describe('images from other websites (Q-28, NFR-08)', () => {
  const page = (blocks: readonly RenderedBlock[]): RenderResult => ({
    path: 'docs/a.md',
    title: 'a',
    blocks,
    outline: [],
    frontMatter: null,
    links: [],
    diagnostics: [],
    durationMs: 0,
  });
  const block = (key: string, html: string, rawHtml = false): RenderedBlock => ({
    key,
    kind: rawHtml ? 'html' : 'paragraph',
    from: 0,
    to: 1,
    html,
    ...(rawHtml ? { rawHtml } : {}),
  });

  /** A gate like the app's: remembers what was loaded (`*`: everything); `mode` fixed per object. */
  function gate(mode: RemoteImageGate['mode'], loaded: readonly string[] = []): RemoteImageGate & { calls: (string | null)[] } {
    const calls: (string | null)[] = [];
    return { mode, calls, isLoaded: (url) => loaded.includes('*') || loaded.includes(url), load: (url) => void calls.push(url) };
  }

  const MD = [
    '![Logo](https://cdn.example/logo.png) and ![](https://img.example:8443/badge.svg) and ![Local](pic.png)',
    '',
    '[![CI](https://cdn.example/logo.png)](https://ci.example)',
  ].join('\n');

  const renderMd = (text = MD) => renderer().render({ path: 'docs/a.md', text, rev: null, theme: 'light' });

  /** Every `src` / `srcset` written through `setAttribute` (the HTML parser does not use it). */
  function recordSrcWrites(): { writes: string[]; restore(): void } {
    const writes: string[] = [];
    const original = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (this: Element, name: string, value: string) {
      if (name === 'src' || name === 'srcset') writes.push(value);
      return original.call(this, name, value);
    };
    return { writes, restore: () => void (Element.prototype.setAttribute = original) };
  }

  it('loads remote images without a gate or with "Load" (the default, like GitHub)', async () => {
    const res = await renderMd();
    commitBlocks(container, res, { sync: true });
    expect([...container.querySelectorAll('img')].map((i) => i.getAttribute('src'))).toEqual([
      'https://cdn.example/logo.png',
      'https://img.example:8443/badge.svg',
      'gitedit-asset://acme-platform/worktree/docs/pic.png',
      'https://cdn.example/logo.png',
    ]);
    expect(container.querySelector(`.${REMOTE_IMAGE_CLASS}`)).toBeNull();
    const other = document.createElement('div');
    document.body.append(other);
    commitBlocks(other, res, { sync: true, remoteImages: gate('load') });
    expect(other.querySelectorAll('img[src^="https:"]')).toHaveLength(3);
    expect(other.querySelector(`.${REMOTE_IMAGE_CLASS}`)).toBeNull();
  });

  it('never loads an image written on the app’s own origin, with or without a gate (F58 review, W1)', async () => {
    const res = await renderMd(
      `![Own](${location.origin}/assets/big.wasm?1) ![Upper](${location.origin.toUpperCase()}/x.png) ![Remote](https://cdn.example/logo.png)`,
    );
    for (const remoteImages of [null, gate('load'), gate('click-to-load', ['*'])]) {
      const target = document.createElement('div');
      document.body.append(target);
      commitBlocks(target, res, { sync: true, remoteImages });
      expect([...target.querySelectorAll('img')].map((i) => i.getAttribute('src'))).toEqual([null, null, 'https://cdn.example/logo.png']);
      expect(target.querySelector(`.${REMOTE_IMAGE_CLASS}`)).toBeNull();
      target.remove();
    }
  });

  it('with "Click to load" shows a placeholder per remote image and never sets its URL until pressed', async () => {
    const res = await renderMd();
    const g = gate('click-to-load');
    const rec = recordSrcWrites();
    const onNavigate = vi.fn();
    try {
      commitBlocks(container, res, { sync: true, remoteImages: g, onNavigate });
      expect(rec.writes.filter((w) => /^https?:/.test(w))).toEqual([]);
      const imgs = [...container.querySelectorAll('img')];
      expect(imgs.map((i) => i.getAttribute('src'))).toEqual([null, null, 'gitedit-asset://acme-platform/worktree/docs/pic.png', null]);
      const phs = [...container.querySelectorAll<HTMLElement>(`.${REMOTE_IMAGE_CLASS}`)];
      // Each placeholder sits right before its image and names the alt text and the host.
      expect(phs.map((p) => (p.nextElementSibling as HTMLImageElement).dataset['remoteSrc'])).toEqual([
        'https://cdn.example/logo.png',
        'https://img.example:8443/badge.svg',
        'https://cdn.example/logo.png',
      ]);
      const load = phs.map((p) => p.querySelector<HTMLButtonElement>('.ge-remote-image__load')!);
      expect(load[0]!.type).toBe('button');
      expect(load[0]!.getAttribute('aria-label')).toBe('Logo. Image from cdn.example. Press to load');
      expect(load[0]!.dataset['hint']).toBe('Press to load this image from cdn.example');
      expect(load[0]!.textContent).toBe('LogoImage from cdn.example. Press to load');
      expect(load[1]!.getAttribute('aria-label')).toBe('Image from img.example:8443. Press to load');
      expect(phs[1]!.querySelector<HTMLElement>('.ge-remote-image__alt')!.hidden).toBe(true);
      // "Load all images on this page" once, on the first placeholder.
      const all = phs.map((p) => p.querySelector<HTMLButtonElement>('.ge-remote-image__all')!);
      expect(all.map((b) => b.hidden)).toEqual([false, true, true]);
      expect(all[0]!.textContent).toBe(LOAD_ALL_IMAGES_LABEL);

      // The linked badge: pressing its placeholder loads it and does not follow the link.
      load[2]!.focus();
      load[2]!.click();
      expect(onNavigate).not.toHaveBeenCalled();
      expect(g.calls).toEqual(['https://cdn.example/logo.png']);
      // Every image with that URL loads; the other one keeps waiting (alone now: no "Load all").
      expect(container.querySelectorAll('img[src="https://cdn.example/logo.png"]')).toHaveLength(2);
      const left = [...container.querySelectorAll<HTMLElement>(`.${REMOTE_IMAGE_CLASS}`)];
      expect(left).toHaveLength(1);
      expect(left[0]!.querySelector<HTMLButtonElement>('.ge-remote-image__all')!.hidden).toBe(true);
      // The pressed button is gone: its image has the focus, outside the tab order.
      expect(document.activeElement).toBe(imgs[3]);
      expect(imgs[3]!.tabIndex).toBe(-1);
      // A middle click on a placeholder does nothing.
      left[0]!.querySelector('button')!.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 1 }));
      expect(imgs[1]!.hasAttribute('src')).toBe(false);
      left[0]!.querySelector<HTMLButtonElement>('.ge-remote-image__load')!.click();
      expect(imgs[1]!.getAttribute('src')).toBe('https://img.example:8443/badge.svg');
      expect(container.querySelector(`.${REMOTE_IMAGE_CLASS}`)).toBeNull();
    } finally {
      rec.restore();
    }
  });

  it('"Load all images on this page" loads every waiting image and tells the gate', async () => {
    const g = gate('click-to-load');
    commitBlocks(container, await renderMd(), { sync: true, remoteImages: g });
    container.querySelector<HTMLButtonElement>('.ge-remote-image__all')!.click();
    expect(g.calls).toEqual([null]);
    expect(container.querySelector(`.${REMOTE_IMAGE_CLASS}`)).toBeNull();
    expect(container.querySelectorAll('img[src^="https:"]')).toHaveLength(3);
  });

  it('a new gate applies to blocks already shown: the setting switches both ways, remembered images stay', async () => {
    const res = await renderMd();
    const handle = commitBlocks(container, res, { sync: true, remoteImages: gate('click-to-load') });
    const imgs = [...container.querySelectorAll('img')];
    expect(container.querySelectorAll(`.${REMOTE_IMAGE_CLASS}`)).toHaveLength(3);
    handle.setRemoteImages(gate('load'));
    expect(imgs.filter((i) => i.getAttribute('src')?.startsWith('https:'))).toHaveLength(3);
    expect(container.querySelector(`.${REMOTE_IMAGE_CLASS}`)).toBeNull();
    // Back to "Click to load": shown images go away again, except the one the gate remembers.
    commitBlocks(container, res, { sync: true, remoteImages: gate('click-to-load', ['https://img.example:8443/badge.svg']) });
    expect(imgs.map((i) => i.getAttribute('src'))).toEqual([
      null,
      'https://img.example:8443/badge.svg',
      'gitedit-asset://acme-platform/worktree/docs/pic.png',
      null,
    ]);
    expect(container.querySelectorAll(`.${REMOTE_IMAGE_CLASS}`)).toHaveLength(2);
    // What was pressed under one gate does not carry over to the next one (another page in the same container).
    container.querySelector<HTMLButtonElement>('.ge-remote-image__all')!.click();
    expect(container.querySelector(`.${REMOTE_IMAGE_CLASS}`)).toBeNull();
    handle.setRemoteImages(gate('click-to-load'));
    expect(container.querySelectorAll(`.${REMOTE_IMAGE_CLASS}`)).toHaveLength(3);
    // No gate at all: images load.
    handle.setRemoteImages(null);
    expect(container.querySelector(`.${REMOTE_IMAGE_CLASS}`)).toBeNull();
    expect(container.querySelectorAll('img[src^="https:"]')).toHaveLength(3);
  });

  it('holds back remote URLs in HTML that did not come from the pipeline (fixture renderers, raw HTML)', () => {
    const rec = recordSrcWrites();
    try {
      commitBlocks(
        container,
        page([
          block(
            'a',
            '<p><img src="https://evil.example/a.png" alt="A"> <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="D"> <img src="/same-origin.png" alt="S"> <img src="http://localhost:3000/abs.png" alt="O"></p>',
          ),
          block(
            'b',
            '<div><img src="https://evil.example/raw.png" alt="R"><picture><source srcset="https://evil.example/dark.png" media="(prefers-color-scheme: dark)"><img src="gitedit-asset://r/worktree/l.png" alt="L"></picture><img src="x.png" srcset="https://evil.example/2x.png 2x" alt="X"></div>',
            true,
          ),
          block('c', '<p><img src="//evil.example/proto.png" alt="P"></p>'),
        ]),
        { sync: true, remoteImages: gate('click-to-load') },
      );
      expect(rec.writes.filter((w) => w.includes('evil.example'))).toEqual([]);
      expect(container.innerHTML).not.toMatch(/\s(src|srcset)="[^"]*evil\.example/);
      expect([...container.querySelectorAll('img')].map((i) => [i.alt, i.getAttribute('src'), i.dataset['remoteSrc'] ?? null])).toEqual([
        ['A', null, 'https://evil.example/a.png'],
        ['D', 'data:image/gif;base64,R0lGODlhAQABAAAAACw=', null],
        ['S', '/same-origin.png', null],
        // An absolute URL on the app's own origin is held and never loaded (F58 review, W1).
        ['O', null, 'http://localhost:3000/abs.png'],
        ['R', null, 'https://evil.example/raw.png'],
        ['L', 'gitedit-asset://r/worktree/l.png', null],
        ['X', 'x.png', null],
        ['P', null, '//evil.example/proto.png'],
      ]);
      expect(container.querySelectorAll(`.${REMOTE_IMAGE_CLASS}`)).toHaveLength(3);
      expect(container.querySelector('source')!.hasAttribute('srcset')).toBe(false);
      expect(container.querySelector('img[alt="X"]')!.hasAttribute('srcset')).toBe(false);
      // Without a placeholder of their own, remote variants next to a local image load with "Load all".
      container.querySelector<HTMLButtonElement>('.ge-remote-image__all')!.click();
      expect(container.querySelector('source')!.getAttribute('srcset')).toBe('https://evil.example/dark.png');
      expect(container.querySelector('img[alt="X"]')!.getAttribute('srcset')).toBe('https://evil.example/2x.png 2x');
      expect(container.querySelector('img[alt="P"]')!.getAttribute('src')).toBe('//evil.example/proto.png');
    } finally {
      rec.restore();
    }
  });

  it('a remote picture loads its sources together with its image', async () => {
    const res = await renderMd(
      '<picture><source media="(prefers-color-scheme: dark)" srcset="https://cdn.example/dark.png"><img src="https://cdn.example/light.png" alt="Mode"></picture>\n',
    );
    commitBlocks(container, res, { sync: true, remoteImages: gate('click-to-load') });
    const source = container.querySelector('source')!;
    const img = container.querySelector('img')!;
    expect([source.getAttribute('srcset'), img.getAttribute('src')]).toEqual([null, null]);
    expect(placeholderOf(img)).not.toBeNull();
    expect(img.parentElement!.localName).toBe('picture');
    container.querySelector<HTMLButtonElement>('.ge-remote-image__load')!.click();
    expect([source.getAttribute('srcset'), img.getAttribute('src')]).toEqual(['https://cdn.example/dark.png', 'https://cdn.example/light.png']);
  });

  it('asks the gate with the URL the browser resolves, the same key as the editor (non-ASCII, spaces, entities)', async () => {
    // Regression: Read keyed images by `data-remote-src` as written, the editor by the Markdown URL, so an image
    // loaded in one view still waited in the other.
    const res = await renderMd(
      '![x](https://example.de/bilder/übersicht.png) ![y](<https://example.com/a b.png>) <img src="https://example.com/q.png?a=1&amp;b=2" alt="q"> ![z](https:cdn.example/z.png)\n',
    );
    const keys = [
      'https://example.de/bilder/%C3%BCbersicht.png',
      'https://example.com/a%20b.png',
      'https://example.com/q.png?a=1&b=2',
      'https://cdn.example/z.png',
    ];
    const g = gate('click-to-load');
    commitBlocks(container, res, { sync: true, remoteImages: g });
    const buttons = [...container.querySelectorAll<HTMLButtonElement>('.ge-remote-image__load')];
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual([
      'x. Image from example.de. Press to load',
      'y. Image from example.com. Press to load',
      'q. Image from example.com. Press to load',
      'z. Image from cdn.example. Press to load',
    ]);
    for (const b of buttons) b.click();
    expect(g.calls).toEqual(keys);
    // Loaded in the editor (the gate remembers those keys): nothing waits.
    const other = document.createElement('div');
    document.body.append(other);
    commitBlocks(other, res, { sync: true, remoteImages: gate('click-to-load', keys) });
    expect(other.querySelector(`.${REMOTE_IMAGE_CLASS}`)).toBeNull();
    expect(other.querySelectorAll('img[src]')).toHaveLength(4);
    other.remove();
  });

  it('a picture source or srcset on another host than the image stays held when only the image is pressed', async () => {
    // Regression: pressing "Image from cdn.example" also gave back a `<source>` from tracker.example, which the
    // browser prefers, so the request went to a host the placeholder never named.
    const res = await renderMd(
      '<picture><source srcset="https://tracker.example/t.png"><source media="(min-width: 1px)" srcset="https://cdn.example/wide.png 1x, https://cdn.example/wide@2x.png 2x"><img src="https://cdn.example/logo.png" alt="Logo"></picture>\n',
    );
    const g = gate('click-to-load');
    const handle = commitBlocks(container, res, { sync: true, remoteImages: g });
    const [tracker, wide] = [...container.querySelectorAll('source')] as [HTMLSourceElement, HTMLSourceElement];
    const logo = container.querySelector<HTMLImageElement>('img[alt="Logo"]')!;
    expect(placeholderOf(logo)!.querySelector('.ge-remote-image__load')!.getAttribute('aria-label')).toBe('Logo. Image from cdn.example. Press to load');
    placeholderOf(logo)!.querySelector<HTMLButtonElement>('.ge-remote-image__load')!.click();
    expect(g.calls).toEqual(['https://cdn.example/logo.png']);
    expect(logo.getAttribute('src')).toBe('https://cdn.example/logo.png');
    // The same host loads with it; the other host does not.
    expect(wide.getAttribute('srcset')).toBe('https://cdn.example/wide.png 1x, https://cdn.example/wide@2x.png 2x');
    expect(tracker.hasAttribute('srcset')).toBe(false);
    // "Load" (or "Load all images on this page") loads it too.
    handle.setRemoteImages(gate('load'));
    expect(tracker.getAttribute('srcset')).toBe('https://tracker.example/t.png');
    // An <img srcset> (HTML that did not come from the pipeline) follows the same rule.
    const g2 = gate('click-to-load');
    commitBlocks(
      container,
      page([block('a', '<p><img src="https://cdn.example/a.png" srcset="https://tracker.example/a2.png 2x, https://cdn.example/a3.png 3x" alt="A"></p>')]),
      {
        sync: true,
        remoteImages: g2,
      },
    );
    const a = container.querySelector<HTMLImageElement>('img[alt="A"]')!;
    expect([a.getAttribute('src'), a.getAttribute('srcset')]).toEqual([null, null]);
    placeholderOf(a)!.querySelector<HTMLButtonElement>('.ge-remote-image__load')!.click();
    expect(a.getAttribute('src')).toBe('https://cdn.example/a.png');
    expect(a.hasAttribute('srcset')).toBe(false);
    commitBlocks(
      container,
      page([block('a', '<p><img src="https://cdn.example/a.png" srcset="https://tracker.example/a2.png 2x, https://cdn.example/a3.png 3x" alt="A"></p>')]),
      {
        sync: true,
        remoteImages: gate('click-to-load', ['*']),
      },
    );
    expect(container.querySelector('img[alt="A"]')!.getAttribute('srcset')).toBe('https://tracker.example/a2.png 2x, https://cdn.example/a3.png 3x');
  });

  it('classifies URLs the way the browser resolves them', () => {
    expect(isRemoteImageUrl('https://cdn.example/a.png', document)).toBe(true);
    expect(isRemoteImageUrl(' HTTP://cdn.example/a.png ', document)).toBe(true);
    expect(isRemoteImageUrl('//cdn.example/a.png', document)).toBe(true);
    expect(isRemoteImageUrl('https:\\\\cdn.example\\a.png', document)).toBe(true);
    expect(isRemoteImageUrl('http://localhost:3000/a.png', document)).toBe(false);
    expect(isRemoteImageUrl('a.png', document)).toBe(false);
    expect(isRemoteImageUrl('gitedit-asset://r/worktree/a.png', document)).toBe(false);
    expect(isRemoteImageUrl('data:image/png;base64,AAAA', document)).toBe(false);
    expect(isRemoteImageUrl('blob:http://localhost:3000/1', document)).toBe(false);
    expect(isRemoteImageUrl('', document)).toBe(false);
    // Written on the app's own origin: never loaded; the app's own root-relative and relative images are.
    expect(isOwnOriginImageUrl('http://localhost:3000/assets/x.wasm?1', document)).toBe(true);
    expect(isOwnOriginImageUrl('//localhost:3000/a.png', document)).toBe(true);
    expect(isOwnOriginImageUrl('/repo-asset/r/worktree/a.png', document)).toBe(false);
    expect(isOwnOriginImageUrl('a.png', document)).toBe(false);
    expect(isOwnOriginImageUrl('https://cdn.example/a.png', document)).toBe(false);
    expect(remoteImageHost('https://bücher.example/a.png')).toBe('xn--bcher-kva.example');
    expect(remoteImageTexts('cdn.example', '')).toEqual({
      note: 'Image from cdn.example. Press to load',
      label: 'Image from cdn.example. Press to load',
      hint: 'Press to load this image from cdn.example',
    });
  });

  it('holdRemoteImages and applyRemoteImages work on any markup (idempotent)', () => {
    const t = document.createElement('template');
    t.innerHTML = '<p><img src="https://cdn.example/a.png" alt="A"><img data-remote-src="javascript:alert(1)" alt="J"></p>';
    holdRemoteImages(t.content, document);
    container.replaceChildren(t.content);
    const allowed = vi.fn(() => false);
    applyRemoteImages(container, document, allowed);
    applyRemoteImages(container, document, allowed);
    expect(container.querySelectorAll(`.${REMOTE_IMAGE_CLASS}`)).toHaveLength(1);
    expect(placeLoadAll(container)).toBe(1);
    // Not an http(s) URL: never loaded, no placeholder.
    applyRemoteImages(container, document, () => true);
    expect(container.querySelector('img[alt="J"]')!.hasAttribute('src')).toBe(false);
    expect(container.querySelector('img[alt="A"]')!.getAttribute('src')).toBe('https://cdn.example/a.png');
    expect(placeLoadAll(container)).toBe(0);
  });
});

describe('anchors and zoom', () => {
  it('finds x and user-content-x targets', () => {
    container.innerHTML = '<h2 id="user-content-steps">Steps</h2><a name="user-content-old"></a><p id="plain">p</p>';
    expect(findAnchorTarget(container, '#steps')?.tagName).toBe('H2');
    expect(findAnchorTarget(container, 'user-content-steps')?.tagName).toBe('H2');
    expect(findAnchorTarget(container, '#old')?.tagName).toBe('A');
    expect(findAnchorTarget(container, '#plain')?.tagName).toBe('P');
    expect(findAnchorTarget(container, '#STEPS')?.tagName).toBe('H2');
    expect(anchorId('#a%20b')).toBe('a b');
  });

  it('finds footnotes whose label is not ASCII: their ids keep it percent-encoded', () => {
    // Regression: clicking the reference of `[^über]` or its ↩ did nothing in Read mode.
    container.innerHTML =
      '<sup><a href="#user-content-fn-%C3%BCber" id="user-content-fnref-%C3%BCber">1</a></sup><li id="user-content-fn-%C3%BCber">note <a href="#user-content-fnref-%C3%BCber">↩</a></li>';
    expect(findAnchorTarget(container, '#user-content-fn-%C3%BCber')?.tagName).toBe('LI');
    expect(findAnchorTarget(container, '#user-content-fnref-%C3%BCber')?.tagName).toBe('A');
    expect(findAnchorTarget(container, '#fn-über')?.tagName).toBe('LI');
  });

  it('zooms with buttons and Ctrl/Cmd + wheel only', async () => {
    const viewport = document.createElement('div');
    const content = document.createElement('div');
    viewport.append(content);
    container.append(viewport);
    const zoom = attachDiagramZoom(viewport, content, { naturalSize: () => ({ width: 600, height: 200 }) });
    expect(zoom.level.get()).toBe(1);
    zoom.zoomIn();
    expect(zoom.level.get()).toBeGreaterThan(1.2);
    zoom.zoomOut();
    expect(zoom.level.get()).toBeCloseTo(1, 2);
    zoom.zoomTo(20);
    expect(zoom.level.get()).toBe(8);
    zoom.reset();
    expect(zoom.level.get()).toBe(1);
    const plain = new WheelEvent('wheel', { deltaY: -100, cancelable: true });
    viewport.dispatchEvent(plain);
    expect(plain.defaultPrevented).toBe(false);
    expect(zoom.level.get()).toBe(1);
    const ctrl = new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, cancelable: true });
    viewport.dispatchEvent(ctrl);
    expect(ctrl.defaultPrevented).toBe(true);
    expect(zoom.level.get()).toBeGreaterThan(1);
    expect(formatZoom(1)).toBe('100%');
    expect(formatZoom(0.725)).toBe('73%');
    zoom.dispose();
  });

  it('takes every remote URL out of Mermaid SVG, also out of its CSS (click-to-load, NFR-08)', () => {
    // Regression: a page's `%%{init: {"themeCSS": "g{mask-image:url(https://tracker.example/p.png)}"}}%%` reached the
    // SVG's <style>, and the shadow root in the app's document loaded it without a click.
    const out = purifySvg(
      [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><defs><linearGradient id="g"><stop offset="0"/></linearGradient>',
        '<marker id="arrow"><path d="M0 0"/></marker></defs>',
        '<style>#m .node rect{fill:url(#g);stroke:#000} #m g{mask-image:url(https://tracker.example/p.png)}',
        '@import url("https://tracker.example/i.css"); @import "https://tracker.example/j.css";',
        '#m .b{background:image-set("https://tracker.example/s.png" 1x)} #m .d{fill:url( "HTTPS:\\\\tracker.example/d.svg#a" )}</style>',
        // CSS escapes are decoded before deciding; what cannot be rewritten precisely is dropped whole.
        '<style>#m .c{cursor:\\75 rl(https://tracker.example/c.png),auto} #m .e{stroke:blue}</style>',
        '<g class="node"><rect width="5" height="5" style="fill:url(https://tracker.example/q.svg#a);stroke:red"/>',
        '<rect fill="url(https://tracker.example/f.svg#a)" filter="url(#g)" width="1" height="1"/>',
        '<path marker-end="url(#arrow)" d="M0 0L1 1"/>',
        '<image href="https://tracker.example/r.png" width="1" height="1"/><image xlink:href="//tracker.example/x.png"/>',
        '<filter id="f"><feImage href="https://tracker.example/fe.png"/></filter><use href="https://tracker.example/u.svg#a"/><text><textPath href="#g">t</textPath></text>',
        '<a href="https://example.com/docs"><text>link</text></a></g></svg>',
      ].join(''),
    );
    expect(out).not.toMatch(/tracker\.example/);
    // Local references and ordinary styles stay; links (which load nothing) too, parked (see the next test).
    expect(out).toContain('fill:url(#g)');
    expect(out).toContain('stroke:#000');
    expect(out).toContain('marker-end="url(#arrow)"');
    expect(out).toContain('filter="url(#g)"');
    expect(out).toContain('stroke:red');
    expect(out).toContain('href="#g"');
    expect(out).toContain('data-ge-href="https://example.com/docs"');
    expect(out).not.toContain('stroke:blue');
  });

  it("keeps a diagram's links from navigating the app's tab by themselves (F58 security review, part 2)", () => {
    // Regression: `click A "https://example.com/phish"` in a Mermaid block replaced the GitEdit tab with that page on
    // one click (the click is retargeted out of the shadow root, so the page's link handling never saw it).
    const out = purifySvg(
      [
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10">',
        '<a xlink:href="https://example.com/phish" target="_top"><text>one</text></a>',
        '<a href="mailto:team@example.com"><text>two</text></a>',
        '<a href="other.md"><text>three</text></a><a href="#/welcome?dialog=remove-repository"><text>four</text></a>',
        '<a href="http://example.com/plain"><text>five</text></a>',
        // An address of its own is never trusted, on a link or elsewhere (review of the fix).
        '<a href="#x" data-ge-href="javascript:alert(1)"><text>six</text></a><g data-ge-href="https://example.com/g"/></svg>',
      ].join(''),
    );
    const doc = new DOMParser().parseFromString(out, 'image/svg+xml');
    const links = [...doc.querySelectorAll('a')].map((a) => [a.getAttribute('href') ?? a.getAttribute('xlink:href'), a.getAttribute('data-ge-href')]);
    expect(links).toEqual([
      [null, 'https://example.com/phish'],
      [null, 'mailto:team@example.com'],
      [null, null],
      // A `#` link would set the app's own hash: the router opens screens and dialogs from it.
      [null, null],
      [null, null],
      [null, null],
    ]);
    expect(out).not.toContain('target=');
    expect(doc.querySelectorAll('[data-ge-href]')).toHaveLength(2);
    // Keyboard users reach a parked link as a link.
    expect([...doc.querySelectorAll('a[data-ge-href]')].map((a) => [a.getAttribute('tabindex'), a.getAttribute('role')])).toEqual([
      ['0', 'link'],
      ['0', 'link'],
    ]);
  });

  it('purifies Mermaid SVG like GitHub (no script, no handlers, styles kept)', () => {
    const out = purifySvg(
      '<svg onload="alert(1)" viewBox="0 0 10 10"><style>.a{fill:red}</style><script>alert(1)</script><g class="a"><rect width="5" height="5" onclick="x()"/><a href="javascript:alert(1)"><text>t</text></a></g><foreignObject><div onmouseover="x()">label</div></foreignObject></svg>',
    );
    expect(out).not.toMatch(/onload|onclick|onmouseover|<script|javascript:/);
    expect(out).toContain('<style>');
    expect(out).toContain('<rect');
    expect(out).toContain('label');
  });
});
