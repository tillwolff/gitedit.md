import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RenderResult } from '@gitedit/render';
import { ServicesProvider } from '../src/services/context';
import { createMockServices } from '../src/services/mock/index';
import { renderMock } from '../src/services/mock/render';
import { DEPLOY_MD } from '../src/services/mock/data/pages';
import { ReadLayout } from '../src/screens/page/read/ReadView';
import type { PagePosition } from '../src/shell/pageModes';

/**
 * Read's scroll target (FR-EDIT-01: switching modes keeps the position). Offset 0 is the page top, where the properties
 * row sits above the first block; the page is often read again right after a switch, and that must not move it.
 */

const PATH = 'docs/guides/deploy.md';

afterEach(() => cleanup());

describe('ReadLayout scroll target', () => {
  it('keeps the page top (properties row) when the page is read again after a switch to Read', async () => {
    const services = createMockServices({ startWithRepository: true });
    const proto = HTMLElement.prototype as unknown as { scrollIntoView: unknown };
    const original = proto.scrollIntoView;
    // A block scrolled into view lands below the properties row: the scroller leaves the page top.
    const scroll = vi.fn(function (this: HTMLElement) {
      const scroller = this.closest<HTMLElement>('[data-testid="read-scroller"]');
      if (scroller) scroller.scrollTop = 90;
    });
    proto.scrollIntoView = scroll;
    try {
      const target: PagePosition = { topOffset: 0 };
      const tree = (result: RenderResult) => (
        <ServicesProvider services={services}>
          <ReadLayout result={result} path={PATH} target={target} aside={null} />
        </ServicesProvider>
      );
      const view = render(tree(renderMock(PATH, DEPLOY_MD)));
      const scroller = view.getByTestId('read-scroller');
      expect(renderMock(PATH, DEPLOY_MD).frontMatter).not.toBeNull();
      await waitFor(() => expect(view.container.querySelector('.ge-block')).not.toBeNull());
      expect(scroller.scrollTop).toBe(0);
      const calls = scroll.mock.calls.length;
      // The page is read again (the same text, a new result): nothing the user did, so the page top stays.
      view.rerender(tree(renderMock(PATH, DEPLOY_MD)));
      view.rerender(tree(renderMock(PATH, DEPLOY_MD)));
      expect(scroller.scrollTop).toBe(0);
      expect(scroll.mock.calls.length).toBe(calls);
    } finally {
      proto.scrollIntoView = original;
    }
  });

  it('still scrolls to a position below the top again when the page is read again (FR-MD-07)', async () => {
    const services = createMockServices({ startWithRepository: true });
    const proto = HTMLElement.prototype as unknown as { scrollIntoView: unknown };
    const original = proto.scrollIntoView;
    const scroll = vi.fn();
    proto.scrollIntoView = scroll;
    try {
      const first = renderMock(PATH, DEPLOY_MD);
      const target: PagePosition = { topOffset: first.blocks[2]!.from };
      const tree = (result: RenderResult) => (
        <ServicesProvider services={services}>
          <ReadLayout result={result} path={PATH} target={target} aside={null} />
        </ServicesProvider>
      );
      const view = render(tree(first));
      await waitFor(() => expect(scroll).toHaveBeenCalled());
      const calls = scroll.mock.calls.length;
      view.rerender(tree(renderMock(PATH, DEPLOY_MD)));
      expect(scroll.mock.calls.length).toBe(calls + 1);
    } finally {
      proto.scrollIntoView = original;
    }
  });
});
