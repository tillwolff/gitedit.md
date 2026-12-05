import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { ServicesProvider } from '../../../services/context';
import { createMockServices } from '../../../services/mock/index';
import { PageScreen } from '../PageScreen';
import { activePageEditor } from './sharedEditor';

/**
 * Math in the first editor of a session (FR-EDIT-08). Its own test file: KaTeX is loaded once per module instance, so
 * here it is still loading when the editor is made, as for the first page opened in Edit after a start.
 */

const BACKEND = 'docs/architecture/backend.md';

afterEach(() => cleanup());

describe('math in the first editor (FR-EDIT-08)', { timeout: 20_000 }, () => {
  it('renders inline formulas once KaTeX has loaded instead of leaving them as errors', async () => {
    // Regression: the editor was made while KaTeX was still loading, its inline formulas rendered as red error source,
    // and nothing rendered them again once it had loaded.
    const services = createMockServices({ startWithRepository: true });
    location.hash = `#/page?path=${encodeURIComponent(BACKEND)}&mode=edit`;
    render(
      <ServicesProvider services={services}>
        <PageScreen path={BACKEND} mode="edit" />
      </ServicesProvider>,
    );
    await waitFor(() => expect(activePageEditor()).not.toBeNull());
    const formulas = () => Array.from(document.querySelectorAll<HTMLElement>('.ge-ed-math-inline'));
    expect(formulas().length).toBeGreaterThan(0);
    await waitFor(() => expect(formulas().filter((f) => f.classList.contains('is-error') || !f.querySelector('.katex'))).toEqual([]), { timeout: 10_000 });
  });
});
