import { describe, expect, it } from 'vitest';
import { sizeLabel } from './format';

describe('sizeLabel', () => {
  it('uses 1024-byte units, so the fixture pipeline.png (85,967 bytes) reads 84 KB as on the Changes board', () => {
    expect(sizeLabel(85_967)).toBe('84 KB');
    expect(sizeLabel(512)).toBe('512 B');
    expect(sizeLabel(1024)).toBe('1 KB');
    expect(sizeLabel(1.2 * 1024 * 1024)).toBe('1.2 MB');
  });
});
