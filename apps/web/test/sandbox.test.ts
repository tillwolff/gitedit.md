import { describe, expect, it } from 'vitest';
import { isolatesCrossSiteFrames, sandboxDeps, sandboxOrigin } from '../src/sandbox';

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
const FIREFOX = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15.1; rv:146.0) Gecko/20100101 Firefox/146.0';
const SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_1) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15';
const IOS_CHROME = 'Mozilla/5.0 (iPad; CPU OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0 Mobile/15E148 Safari/604.1';
const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36';

describe('the sandbox origin (D-60)', () => {
  it('frames the sandbox pages on the origin the build names (apps/web-sandbox SANDBOX_PATHS)', () => {
    expect(sandboxDeps('https://web-sandbox.example', CHROME)).toEqual({
      mermaidUrl: 'https://web-sandbox.example/mermaid/index.html',
      officeViewerUrl: 'https://web-sandbox.example/office/index.html',
      drawioBase: 'https://web-sandbox.example/drawio/',
      drawioIsolated: true,
    });
    expect(sandboxDeps('https://web-sandbox.example', SAFARI).drawioIsolated).toBe(false);
  });

  it('without one: no Mermaid, simple views for Word and PowerPoint, no diagram editor', () => {
    expect(sandboxDeps(null, CHROME)).toEqual({ mermaidUrl: null, officeViewerUrl: null });
  });

  it('lets draw.io boot on idle only where the browser gives another site its own process (D-30)', () => {
    expect([CHROME, FIREFOX, SAFARI, IOS_CHROME, ANDROID].map(isolatesCrossSiteFrames)).toEqual([true, true, false, false, false]);
  });

  it('takes only an http(s) origin', () => {
    expect(sandboxOrigin('https://web-sandbox.example')).toBe('https://web-sandbox.example');
    expect(sandboxOrigin('http://localhost:5321')).toBe('http://localhost:5321');
    for (const bad of [undefined, '', 'web-sandbox.example', 'https://web-sandbox.example/', 'https://x.example/mermaid', 'javascript:alert(1)', 'data:,x'])
      expect({ bad, origin: sandboxOrigin(bad) }).toEqual({ bad, origin: null });
  });
});
