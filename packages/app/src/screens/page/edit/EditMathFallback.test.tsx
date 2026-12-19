import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ServicesProvider } from '../../../services/context';
import { createMockServices } from '../../../services/mock/index';
import { PageScreen } from '../PageScreen';
import { createPageEditorHost, onMathFallback, whenMathLoaded } from './editorHost';
import { activePageEditor } from './sharedEditor';

/** Formulas KaTeX rejects in the editor (F26, FR-EDIT-08): MathJax renders them in the background, as in Read. */

const PAGE = 'docs/architecture/backend.md';

afterEach(() => cleanup());

describe('MathJax fallback in the editor (F26)', { timeout: 30_000 }, () => {
  it('shows MathJax pictures of formulas KaTeX rejects once they are ready, and KaTeX for the rest', async () => {
    const services = createMockServices({ startWithRepository: true });
    services.mock.simulateExternalChange(PAGE, '# Backend\n\nBoxed $\\bbox[2px]{x}$ and $x^2$, bad $\\frac{1}{$.\n\n$$\n\\cancelto{0}{x}\n$$\n');
    location.hash = `#/page?path=${encodeURIComponent(PAGE)}&mode=edit`;
    render(
      <ServicesProvider services={services}>
        <PageScreen path={PAGE} mode="edit" />
      </ServicesProvider>,
    );
    await waitFor(() => expect(activePageEditor()).not.toBeNull());
    const inline = () => Array.from(document.querySelectorAll<HTMLElement>('.ge-ed-math-inline'));
    await waitFor(
      () =>
        expect(
          inline().map((f) =>
            f.classList.contains('is-error') ? 'error' : f.querySelector('.ge-mathjax') ? 'mathjax' : f.querySelector('.katex') ? 'katex' : '?',
          ),
        ).toEqual(['mathjax', 'katex', 'error']),
      { timeout: 20_000 },
    );
    await waitFor(() => expect(document.querySelector('.ge-ed-math__preview .ge-mathjax--display svg')).not.toBeNull(), { timeout: 20_000 });
  });

  it("asks MathJax once per formula, tells listeners when a picture is ready, and keeps KaTeX's error otherwise", async () => {
    const host = createPageEditorHost(createMockServices({ startWithRepository: true }), PAGE);
    await whenMathLoaded();
    let heard = 0;
    const off = onMathFallback(() => heard++);
    try {
      expect(() => host.renderMathPreview!('\\enclose{box}{y}', false)).toThrow(/enclose/);
      // Still working on it: the same error, no second MathJax run.
      expect(() => host.renderMathPreview!('\\enclose{box}{y}', false)).toThrow(/enclose/);
      await waitFor(() => expect(heard).toBe(1), { timeout: 20_000 });
      expect(String(host.renderMathPreview!('\\enclose{box}{y}', false))).toMatch(/^<span class="ge-mathjax"><svg /);
      expect(() => host.renderMathPreview!('\\frac{1}{', true)).toThrow(/Expected '}'|end of input/);
      await new Promise((r) => setTimeout(r, 100));
      expect(() => host.renderMathPreview!('\\frac{1}{', true)).toThrow(/Expected '}'|end of input/);
      expect(heard).toBe(1);
    } finally {
      off();
    }
  });
});
