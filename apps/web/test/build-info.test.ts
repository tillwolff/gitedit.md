import { describe, expect, it } from 'vitest';
import { sourceCommit } from '../vite.config';

describe('sourceCommit (the commit /build.json and About name, F58)', () => {
  it('takes GITEDIT_SOURCE_COMMIT and refuses anything but a full commit id', () => {
    expect(sourceCommit({ GITEDIT_SOURCE_COMMIT: 'b'.repeat(40) })).toBe('b'.repeat(40));
    expect(() => sourceCommit({ GITEDIT_SOURCE_COMMIT: 'main' })).toThrow(/full commit id/);
  });

  it('otherwise reads the checkout, and gives null outside one', () => {
    expect(sourceCommit({})).toMatch(/^[0-9a-f]{40}$/);
    expect(sourceCommit({}, '/')).toBeNull();
  });
});
