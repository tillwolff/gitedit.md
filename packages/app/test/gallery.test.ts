import { describe, expect, it } from 'vitest';
import { DESIGNED_STATES } from '../src/gallery/GalleryScreen';

/** The gallery (dev:web `#/gallery`): one entry per design board, so each board links to the state that matches it. */
describe('gallery', () => {
  it('names every board once (the list is keyed by board)', () => {
    // Regression: GitHub Copilot's token state reused SettingsAIProviders, and React warned about the duplicate key.
    const boards = DESIGNED_STATES.map((s) => s.board);
    expect(boards.filter((b, i) => boards.indexOf(b) !== i)).toEqual([]);
  });
});
