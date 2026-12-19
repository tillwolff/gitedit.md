import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { trimTrailing, trimTrailingSeparators } from '../src';

describe('trimTrailing (CodeQL js/polynomial-redos)', () => {
  it('drops the run of the given characters at the end, as /[…]+$/ did', () => {
    expect(trimTrailing('a//', '/')).toBe('a');
    expect(trimTrailing('///', '/')).toBe('');
    expect(trimTrailing('a/b', '/')).toBe('a/b');
    expect(trimTrailing('- [ ] \t ', ' \t')).toBe('- [ ]');
    expect(trimTrailingSeparators('C:\\docs\\/')).toBe('C:\\docs');
    fc.assert(
      fc.property(fc.string({ unit: fc.constantFrom('a', '/', '\\', ' ', '\t') }), (s) => {
        expect(trimTrailing(s, '/')).toBe(s.replace(/\/+$/, ''));
        expect(trimTrailingSeparators(s)).toBe(s.replace(/[\\/]+$/, ''));
        expect(trimTrailing(s, ' \t')).toBe(s.replace(/[ \t]+$/, ''));
      }),
    );
  });

  it('takes linear time on a long run of the character that is not at the end', () => {
    const s = `${'/'.repeat(200_000)}x`;
    expect(trimTrailing(s, '/')).toBe(s);
    expect(trimTrailingSeparators(`${s}${'/'.repeat(200_000)}`)).toBe(s);
  });
});
