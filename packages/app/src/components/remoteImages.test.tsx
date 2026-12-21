import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EditorController } from '@gitedit/editor';
import { ServicesProvider } from '../services/context';
import { createMockServices, type MockAppServices } from '../services/mock/index';
import { renderMock } from '../services/mock/render';
import { useLocation } from '../router';
import { useUiStore } from '../store';
import { CommandLayer } from '../shell/CommandLayer';
import { OverlayHost } from '../overlays/OverlayHost';
import { PageScreen } from '../screens/page/PageScreen';
import { activePageEditor } from '../screens/page/edit/sharedEditor';
import { Rendered } from './Rendered';
import { RenderedDiffView } from '../diff-views/RenderedDiffView';
import { loadRemoteImage, remoteImageGate } from './remoteImages';

/**
 * Images from other websites (Q-28, FR-ASSET-01, NFR-08): the setting "Images from other websites: Load | Click to
 * load" applied in Read (Rendered) and Edit (the editor's image node view), sharing what the user loaded per page.
 */
const PAGE = 'docs/guides/deploy.md';
const LOGO = 'https://cdn.example/logo.png';
const BADGE = 'https://img.example/badge.svg';
const TEXT = `# Remote\n\n![Logo](${LOGO}) and ![](${BADGE}) and ![Local](pipeline.png)\n`;

afterEach(() => cleanup());

describe('remoteImageGate (per page, per session)', () => {
  it('keeps its identity until the setting or the page’s loaded images change', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const a = remoteImageGate(services, PAGE);
    expect(a.mode).toBe('load');
    expect(remoteImageGate(services, PAGE)).toBe(a);
    await services.settings.update({ remoteImages: 'click-to-load' });
    const b = remoteImageGate(services, PAGE);
    expect(b).not.toBe(a);
    expect(b.mode).toBe('click-to-load');
    expect(b.isLoaded(LOGO)).toBe(false);
    // Another page's loads do not change this page's gate.
    loadRemoteImage(services, 'docs/other.md', LOGO);
    expect(remoteImageGate(services, PAGE)).toBe(b);
    expect(remoteImageGate(services, 'docs/other.md').isLoaded(LOGO)).toBe(true);
    b.load(LOGO);
    const c = remoteImageGate(services, PAGE);
    expect(c).not.toBe(b);
    expect([c.isLoaded(LOGO), c.isLoaded(BADGE)]).toEqual([true, false]);
    // Loading the same URL again changes nothing.
    c.load(LOGO);
    expect(remoteImageGate(services, PAGE)).toBe(c);
    c.load(null);
    const d = remoteImageGate(services, PAGE);
    expect([d.isLoaded(LOGO), d.isLoaded(BADGE), d.isLoaded('https://later.example/x.png')]).toEqual([true, true, true]);
    // The memory belongs to these services (another window or test starts empty).
    const fresh = createMockServices({ startWithRepository: true, latencyMs: 0 });
    expect(remoteImageGate(fresh, PAGE, 'click-to-load').isLoaded(LOGO)).toBe(false);
  });
});

describe('the desktop network-level backstop', () => {
  it('hears of each host the user loaded an image from, once, before the image gets its URL', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const allowed: string[][] = [];
    (services.system as { allowRemoteImages?: (urls: readonly string[]) => Promise<void> }).allowRemoteImages = async (urls) => void allowed.push([...urls]);
    await services.settings.update({ remoteImages: 'click-to-load' });
    const gate = remoteImageGate(services, PAGE);
    expect(gate.isLoaded(LOGO)).toBe(false);
    expect(allowed).toEqual([]);
    gate.load(LOGO);
    expect(allowed).toEqual([['https://cdn.example']]);
    // Asked again (every view of the page): the host is already allowed.
    expect(remoteImageGate(services, PAGE).isLoaded(LOGO)).toBe(true);
    loadRemoteImage(services, PAGE, 'https://cdn.example/other.png');
    expect(allowed).toEqual([['https://cdn.example']]);
    // "Load all images on this page": each image's host is allowed when a view asks for it, also images added later.
    remoteImageGate(services, PAGE).load(null);
    expect(allowed).toEqual([['https://cdn.example']]);
    expect(remoteImageGate(services, PAGE).isLoaded(BADGE)).toBe(true);
    expect(remoteImageGate(services, PAGE).isLoaded('https://later.example/x.png')).toBe(true);
    expect(allowed).toEqual([['https://cdn.example'], ['https://img.example'], ['https://later.example']]);
  });

  it('a gate a view still holds after "Load all" on the page knows it (the view gives the image its URL at once)', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const allowed: string[][] = [];
    (services.system as { allowRemoteImages?: (urls: readonly string[]) => Promise<void> }).allowRemoteImages = async (urls) => void allowed.push([...urls]);
    await services.settings.update({ remoteImages: 'click-to-load' });
    const held = remoteImageGate(services, PAGE);
    remoteImageGate(services, PAGE).load(null);
    expect(held.isLoaded(BADGE)).toBe(true);
    expect(allowed).toEqual([['https://img.example']]);
  });
});

describe('the desktop network-level backstop: a host main did not hear of', () => {
  it('is sent again the next time an image of it is asked for', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const allowed: string[][] = [];
    let fail = true;
    (services.system as { allowRemoteImages?: (urls: readonly string[]) => Promise<void> }).allowRemoteImages = async (urls) => {
      allowed.push([...urls]);
      if (fail) throw new Error('main went away');
    };
    await services.settings.update({ remoteImages: 'click-to-load' });
    remoteImageGate(services, PAGE).load(LOGO);
    await new Promise((r) => setTimeout(r, 0));
    fail = false;
    expect(remoteImageGate(services, PAGE).isLoaded(LOGO)).toBe(true);
    expect(remoteImageGate(services, PAGE).isLoaded(LOGO)).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(allowed).toEqual([['https://cdn.example'], ['https://cdn.example']]);
  });
});

describe('Rendered (Read, previews, diffs)', () => {
  function mountRendered(services: MockAppServices, n = 1) {
    const result = renderMock(PAGE, TEXT);
    return render(
      <ServicesProvider services={services}>
        {Array.from({ length: n }, (_, i) => (
          <Rendered key={i} result={result} />
        ))}
      </ServicesProvider>,
    );
  }

  it('loads remote images with "Load" (the default)', () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const { container } = mountRendered(services);
    expect([...container.querySelectorAll('img')].map((i) => i.getAttribute('src')?.slice(0, 30))).toEqual([
      LOGO,
      BADGE,
      expect.stringMatching(/^data:image\/svg\+xml/),
    ]);
    expect(container.querySelector('.ge-remote-image')).toBeNull();
  });

  it('with "Click to load" shows placeholders; a press loads the image in every view of the page', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    await services.settings.update({ remoteImages: 'click-to-load' });
    const { container } = mountRendered(services, 2);
    const [first, second] = [...container.querySelectorAll<HTMLElement>('.ge-markdown')] as [HTMLElement, HTMLElement];
    for (const view of [first, second]) {
      expect([...view.querySelectorAll('img')].map((i) => i.hasAttribute('src'))).toEqual([false, false, true]);
      expect(view.querySelectorAll('.ge-remote-image')).toHaveLength(2);
    }
    expect(screen.getAllByRole('button', { name: 'Logo. Image from cdn.example. Press to load' })).toHaveLength(2);
    fireEvent.click(first.querySelector<HTMLButtonElement>('.ge-remote-image__load')!);
    await waitFor(() => expect(second.querySelector('img')!.getAttribute('src')).toBe(LOGO));
    expect(first.querySelector('img')!.getAttribute('src')).toBe(LOGO);
    expect(remoteImageGate(services, PAGE).isLoaded(LOGO)).toBe(true);
    expect([...second.querySelectorAll('img')][1]!.hasAttribute('src')).toBe(false);
  });

  it('switching the setting updates open pages both ways', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const { container } = mountRendered(services);
    const imgs = () => [...container.querySelectorAll('img')].map((i) => i.hasAttribute('src'));
    expect(imgs()).toEqual([true, true, true]);
    await act(() => services.settings.update({ remoteImages: 'click-to-load' }));
    expect(imgs()).toEqual([false, false, true]);
    expect(container.querySelectorAll('.ge-remote-image')).toHaveLength(2);
    // "Load all images on this page" sits on the first placeholder only.
    const all = [...container.querySelectorAll<HTMLButtonElement>('.ge-remote-image__all')];
    expect(all.map((b) => b.hidden)).toEqual([false, true]);
    await act(() => services.settings.update({ remoteImages: 'load' }));
    expect(imgs()).toEqual([true, true, true]);
    expect(container.querySelector('.ge-remote-image')).toBeNull();
  });
});

describe('rendered diffs (Changes, Compare)', () => {
  it('a changed remote image waits behind placeholders on both sides; a press loads that version only', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    await services.settings.update({ remoteImages: 'click-to-load' });
    const OLD = 'https://cdn.example/arch-v1.png';
    const NEW = 'https://cdn.example/arch-v2.png';
    const { container } = render(
      <ServicesProvider services={services}>
        <RenderedDiffView blocks={[{ id: 'img', type: 'image', change: 'mod', alt: 'Architecture', oldSrc: OLD, newSrc: NEW }]} layout="split" path={PAGE} />
      </ServicesProvider>,
    );
    await waitFor(() => expect(container.querySelectorAll('.ge-remote-image')).toHaveLength(2));
    expect([...container.querySelectorAll('img')].map((i) => [i.dataset['remoteSrc'], i.hasAttribute('src')])).toEqual([
      [OLD, false],
      [NEW, false],
    ]);
    fireEvent.click(container.querySelectorAll<HTMLButtonElement>('.ge-remote-image__load')[1]!);
    await waitFor(() => expect(container.querySelector(`img[data-remote-src="${NEW}"]`)!.getAttribute('src')).toBe(NEW));
    expect(container.querySelector(`img[data-remote-src="${OLD}"]`)!.hasAttribute('src')).toBe(false);
    expect(remoteImageGate(services, PAGE).isLoaded(NEW)).toBe(true);
  });
});

describe('Edit (the editor’s image node view)', { timeout: 20_000 }, () => {
  beforeEach(() => useUiStore.setState({ cursor: null, saveState: 'saved', fileInfo: null }));

  function Routes() {
    const { route } = useLocation();
    if (route.screen === 'page') return <PageScreen key={route.path} path={route.path} mode={route.mode} />;
    return null;
  }

  async function mountEdit(services: MockAppServices): Promise<EditorController> {
    services.mock.simulateExternalChange(PAGE, TEXT);
    location.hash = `#/page?path=${encodeURIComponent(PAGE)}&mode=edit`;
    render(
      <ServicesProvider services={services}>
        <CommandLayer />
        <Routes />
        <OverlayHost />
      </ServicesProvider>,
    );
    let ctl: EditorController | null = null;
    await waitFor(() => {
      ctl = activePageEditor();
      expect(ctl).not.toBeNull();
    });
    await waitFor(() => expect(document.querySelectorAll('.ge-ed-img')).toHaveLength(3));
    return ctl!;
  }
  const editorImgs = () => [...document.querySelectorAll<HTMLElement>('.ge-ed-img')].map((n) => n.querySelector('img')!.getAttribute('src'));

  it('follows the setting, shares loaded images with Read, and loading changes nothing in the page', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    await services.settings.update({ remoteImages: 'click-to-load' });
    const ctl = await mountEdit(services);
    expect(editorImgs().slice(0, 2)).toEqual([null, null]);
    expect(screen.getByRole('button', { name: 'Logo. Image from cdn.example. Press to load' })).toBeTruthy();
    // Loaded in another view of the page (Read): the editor shows it at once.
    act(() => loadRemoteImage(services, PAGE, BADGE));
    expect(editorImgs().slice(0, 2)).toEqual([null, BADGE]);
    // Pressed in the editor: the page's gate remembers it for Read.
    fireEvent.click(screen.getByRole('button', { name: 'Logo. Image from cdn.example. Press to load' }));
    expect(editorImgs().slice(0, 2)).toEqual([LOGO, BADGE]);
    expect(remoteImageGate(services, PAGE).isLoaded(LOGO)).toBe(true);
    expect(ctl.document.text).toBe(TEXT);
    expect(ctl.state.get().dirty).toBe(false);
  });

  it('switching the setting while the page is open applies at once', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    await mountEdit(services);
    expect(editorImgs().slice(0, 2)).toEqual([LOGO, BADGE]);
    await act(() => services.settings.update({ remoteImages: 'click-to-load' }));
    expect(editorImgs().slice(0, 2)).toEqual([null, null]);
    expect(document.querySelectorAll('.ge-ed-img--waiting')).toHaveLength(2);
    await act(() => services.settings.update({ remoteImages: 'load' }));
    expect(editorImgs().slice(0, 2)).toEqual([LOGO, BADGE]);
  });

  it('"Download into repo" in the image popover stores a copy as an asset and points the page at it', async () => {
    const services = createMockServices({ startWithRepository: true, latencyMs: 0 });
    const ctl = await mountEdit(services);
    const logo = document.querySelector<HTMLElement>('.ge-ed-img')!;
    fireEvent.dblClick(logo.querySelector('img')!);
    const dialog = await screen.findByRole('dialog', { name: 'Image' });
    expect(within(dialog).getByText('Image from cdn.example')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Download into repo' }));
    await waitFor(() => expect(ctl.document.text).toBe(TEXT.replace(LOGO, 'deploy.assets/logo.png')));
    expect(editorImgs()[0]).not.toBe(LOGO);
  });
});
