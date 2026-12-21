import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ServicesProvider } from '../../services/context';
import { CONTENT_WIDTH_MAX, CONTENT_WIDTH_MIN, clampContentWidth } from '../../services/contentWidth';
import { createMockServices } from '../../services/mock/index';
import { AppearanceSync } from '../../shell/Appearance';
import { ContentWidthResizers } from './ContentWidthResizers';

type Services = ReturnType<typeof createMockServices>;

/**
 * Read's layout in small: a column centred in a scroller of `parentWidth` px, with the column's rendered width as its
 * CSS gives it (happy-dom has no layout): the stored width times the text size, at most what the scroller allows.
 */
function renderColumn(parentWidth = 1400) {
  const services = createMockServices({ startWithRepository: true });
  const room = (parent: number, zoom: number) => parent / zoom - 48;
  const column = document.createElement('article');
  const scroller = document.createElement('div');
  scroller.append(column);
  Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: parentWidth });
  column.getBoundingClientRect = () => {
    const zoom = Number(document.documentElement.style.getPropertyValue('--ge-content-zoom')) || 1;
    const width = Math.min(parseFloat(document.documentElement.style.getPropertyValue('--ge-content-width')) * zoom, parentWidth - 48 * zoom);
    const left = (parentWidth - width) / 2;
    return DOMRect.fromRect({ x: left, y: 0, width, height: 600 });
  };
  render(
    <ServicesProvider services={services}>
      <AppearanceSync />
      <ContentWidthResizers column={column} room={room} />
    </ServicesProvider>,
  );
  return { services, handle: screen.getByRole('separator', { name: 'Page width' }), mirror: screen.getByTestId('content-resizer-left') };
}

const stored = (services: Services) => services.settings.value.get().contentWidth;
const cssWidth = () => document.documentElement.style.getPropertyValue('--ge-content-width');

async function drag(el: HTMLElement, from: number, to: number) {
  fireEvent.pointerDown(el, { button: 0, clientX: from, pointerId: 1 });
  fireEvent.pointerMove(el, { clientX: to, pointerId: 1 });
  const during = cssWidth();
  fireEvent.pointerUp(el, { clientX: to, pointerId: 1 });
  await act(async () => {});
  return during;
}

describe('ContentWidthResizers: the page width dividers in Read and Edit (#180)', () => {
  afterEach(() => {
    cleanup();
    for (const p of ['--ge-content-width', '--ge-content-zoom', '--ge-tree-width', '--ge-chat-width']) document.documentElement.style.removeProperty(p);
  });

  it('reads the stored width in px, and the Normal and Wide of earlier versions', () => {
    expect(clampContentWidth(1040)).toBe(1040);
    expect(clampContentWidth(733.6)).toBe(734);
    expect(clampContentWidth('wide')).toBe(880);
    expect(clampContentWidth('normal')).toBe(680);
    expect(clampContentWidth(undefined)).toBe(680);
    expect(clampContentWidth(Number.NaN)).toBe(680);
    expect(clampContentWidth(10)).toBe(CONTENT_WIDTH_MIN);
    expect(clampContentWidth(1e6)).toBe(CONTENT_WIDTH_MAX);
  });

  it('has one separator for the keyboard and assistive technology; the left edge is a mirror out of the tab order', () => {
    const { handle, mirror } = renderColumn();
    expect(screen.getAllByRole('separator')).toEqual([handle]);
    expect(handle.getAttribute('aria-valuenow')).toBe('680');
    expect(handle.tabIndex).toBe(0);
    expect(mirror.tabIndex).toBe(-1);
    expect(mirror.getAttribute('aria-hidden')).toBe('true');
    expect(cssWidth()).toBe('680px');
  });

  it('widens the centred column on both sides: an edge dragged 50 px adds 100 px, from either edge', async () => {
    const { services, handle, mirror } = renderColumn();
    expect(await drag(handle, 1050, 1100)).toBe('780px');
    expect(stored(services)).toBe(780);
    // A dragged width is Custom in Settings, which goes back to it.
    expect(services.settings.value.get().contentWidthCustom).toBe(780);
    expect(handle.getAttribute('aria-valuenow')).toBe('780');
    // The left edge widens when dragged to the left.
    expect(await drag(mirror, 310, 260)).toBe('880px');
    expect(stored(services)).toBe(880);
    expect(await drag(mirror, 260, 460)).toBe('480px');
    expect(stored(services)).toBe(480);
  });

  it('stores the width at 100 % text size when the text is larger', async () => {
    const { services, handle } = renderColumn();
    await act(() => services.settings.update({ fontScale: 125 }));
    // The column shows 850 px; its edge dragged 50 px to the right shows 950 px, which is 760 px at 100 %.
    await drag(handle, 1125, 1175);
    expect(stored(services)).toBe(760);
  });

  it('keeps within the room the window gives and the narrowest width', async () => {
    const { services, handle } = renderColumn(900);
    await drag(handle, 800, 2000);
    expect(stored(services)).toBe(852);
    await drag(handle, 876, 0);
    expect(stored(services)).toBe(CONTENT_WIDTH_MIN);
  });

  it('moves with the arrow keys, Home and End, and a double-click goes back to Default', async () => {
    const { services, handle, mirror } = renderColumn();
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    await act(async () => {});
    expect(stored(services)).toBe(696);
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    await act(async () => {});
    expect(stored(services)).toBe(664);
    fireEvent.keyDown(handle, { key: 'End' });
    await act(async () => {});
    expect(stored(services)).toBe(1400 - 48);
    fireEvent.keyDown(handle, { key: 'Home' });
    await act(async () => {});
    expect(stored(services)).toBe(CONTENT_WIDTH_MIN);
    fireEvent.doubleClick(mirror);
    await act(async () => {});
    expect(stored(services)).toBe(680);
    expect(cssWidth()).toBe('680px');
  });
});
