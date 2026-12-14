import { describe, expect, it } from 'vitest';
import { sandboxDeps, sandboxOrigin } from '../src/sandbox';

describe('the sandbox origin (D-60)', () => {
  it('frames the sandbox pages on the origin the build names (apps/web-sandbox SANDBOX_PATHS)', () => {
    expect(sandboxDeps('https://web-sandbox.example', '9.9.9')).toEqual({
      mermaidUrl: 'https://web-sandbox.example/mermaid/index.html',
      officeViewerUrl: 'https://web-sandbox.example/office/index.html',
      drawioBase: 'https://web-sandbox.example/drawio/9.9.9/',
      drawioIsolated: true,
    });
  });

  it('without one: simple views for Word and PowerPoint, no diagram editor', () => {
    expect(sandboxDeps(null)).toEqual({ officeViewerUrl: null });
  });

  it('takes only an http(s) origin', () => {
    expect(sandboxOrigin('https://web-sandbox.example')).toBe('https://web-sandbox.example');
    expect(sandboxOrigin('http://localhost:5321')).toBe('http://localhost:5321');
    for (const bad of [undefined, '', 'web-sandbox.example', 'https://web-sandbox.example/', 'https://x.example/mermaid', 'javascript:alert(1)', 'data:,x'])
      expect({ bad, origin: sandboxOrigin(bad) }).toEqual({ bad, origin: null });
  });
});
