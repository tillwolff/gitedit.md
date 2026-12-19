import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { cloneName, hostKey, joinHost, splitHost } from '../src/cli/util';

const LONG = 200_000;

describe('host path helpers (CodeQL js/polynomial-redos)', () => {
  it('names a clone after the last segment of its URL, without .git, as the old regex did', () => {
    expect(cloneName('https://github.com/acme/docs.git')).toBe('docs');
    expect(cloneName('https://github.com/acme/docs.git//')).toBe('docs');
    expect(cloneName('git@github.com:docs')).toBe('docs');
    expect(cloneName('C:\\repos\\docs\\')).toBe('docs');
    expect(cloneName('https://host/.git')).toBe('.git');
    expect(cloneName('host:')).toBe('host:');
    const old = (url: string) => /([^/\\:]+?)(?:\.git)?[/\\]*$/.exec(url)?.[1] ?? url;
    fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom('a', '.', 'g', 'i', 't', '/', '\\', ':') }), (url) => {
        expect(cloneName(url)).toBe(old(url));
      }),
    );
  });

  it('trims trailing separators in linear time', () => {
    const dots = `${'.'.repeat(LONG)}x`;
    expect(cloneName(`${dots}/`)).toBe(dots);
    const slashes = `a${'/'.repeat(LONG)}b`;
    expect(splitHost(slashes).name).toBe('b');
    expect(hostKey(slashes, false)).toBe(slashes);
    expect(joinHost(slashes, 'c')).toBe(`${slashes}/c`);
  });
});
