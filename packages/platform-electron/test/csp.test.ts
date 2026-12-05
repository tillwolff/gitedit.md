import { describe, expect, it } from 'vitest';
import { buildRendererCsp, buildRenderSandboxCsp } from '../src/index';

describe('CSP', () => {
  it('production policy is strict and enforces Trusted Types', () => {
    const csp = buildRendererCsp({ dev: false });
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).not.toContain("unsafe-eval'" + ' ');
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(csp).toContain("require-trusted-types-for 'script'");
    expect(csp).toContain('frame-src gitedit-render: gitedit-drawio:');
    expect(csp).toContain("object-src 'none'");
    // D-40: the File screen plays repository video and audio, never media from other websites.
    expect(csp).toContain("media-src 'self' blob: gitedit-asset:");
    expect(csp).not.toMatch(/media-src[^;]*https:/);
  });

  it('dev policy allows the dev server and HMR socket', () => {
    const csp = buildRendererCsp({ dev: true, devOrigin: 'http://localhost:5318' });
    expect(csp).toContain("connect-src 'self' http://localhost:5318 ws://localhost:5318");
    expect(csp).not.toContain('require-trusted-types-for');
  });

  it('sandbox policy blocks network', () => {
    expect(buildRenderSandboxCsp(['app://gitedit'])).toContain("connect-src 'none'");
  });
});
