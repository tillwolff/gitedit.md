import { describe, expect, it } from 'vitest';
// @ts-expect-error -- a plain ES module of the build scripts, without types
import { resolvable, unshippedImports } from '../scripts/bundle-imports.mjs';

/**
 * The build's check that a Node bundle needs nothing at run time the packaged app does not ship (only electron and
 * @parcel/watcher are there; D-42: the GitHub Copilot SDK must be inside dist/host, or the first sign-in fails).
 */
const SHIPPED = ['electron', '@parcel/watcher'];
const chunk = (o: { imports?: string[]; dynamicImports?: string[]; code?: string; fileName?: string }) => ({
  type: 'chunk',
  fileName: o.fileName ?? 'index.mjs',
  imports: o.imports ?? [],
  dynamicImports: o.dynamicImports ?? [],
  code: o.code ?? '',
});

describe('unshippedImports', () => {
  it('accepts Node built-ins, electron and @parcel/watcher', () => {
    const result = { output: [chunk({ imports: ['node:fs', 'path', 'electron', 'fs/promises'], dynamicImports: ['@parcel/watcher'] })] };
    expect(unshippedImports(result, SHIPPED)).toEqual([]);
    expect(resolvable('@parcel/watcher/wrapper', SHIPPED)).toBe(true);
    expect(resolvable('@parcel/watcher-extra', SHIPPED)).toBe(false);
    // The built-ins' own subpaths, but not npm packages named like them (`punycode/` is the npm package).
    for (const builtin of ['fs/promises', 'path/posix', 'node:stream/web']) expect(resolvable(builtin, SHIPPED)).toBe(true);
    for (const other of ['punycode/', 'string_decoder/', 'events/', 'fs/foo']) expect(resolvable(other, SHIPPED)).toBe(false);
  });

  it('names what a CommonJS bundle (the preload) requires', () => {
    const result = {
      output: [chunk({ fileName: 'index.cjs', imports: ['electron'], code: 'const e = require("electron"); try { require("optional-native"); } catch {}' })],
    };
    expect(unshippedImports(result, SHIPPED)).toEqual(['optional-native']);
  });

  it('names a package left outside the bundle, static or dynamic', () => {
    const result = { output: [chunk({ imports: ['@github/copilot-sdk'], dynamicImports: ['koffi'] })] };
    expect(unshippedImports(result, SHIPPED)).toEqual(['@github/copilot-sdk', 'koffi']);
  });

  it('names what bundled CommonJS code requires at run time, but not the bundle’s own chunks or strings', () => {
    const code = [
      'const a = __require("util"); const b = __require(\'vscode-jsonrpc/node\');',
      // Text that only looks like an import (a library's messages, code a schema compiler writes out) is not one.
      'const doc = "import { x } from \'queued\'";',
      'const gen = _`require("ajv/dist/runtime/validation_error").default`;',
      'const c = __require("./local.js");',
    ].join('\n');
    const result = { output: [chunk({ code, imports: ['chunk-a1.mjs'] }), chunk({ fileName: 'chunk-a1.mjs' }), { type: 'asset', fileName: 'x.map' }] };
    expect(unshippedImports(result, SHIPPED)).toEqual(['vscode-jsonrpc/node']);
  });

  it('reads an array of build results', () => {
    expect(unshippedImports([{ output: [chunk({ imports: ['zod'] })] }, { output: [chunk({ imports: ['electron'] })] }], SHIPPED)).toEqual(['zod']);
  });
});
