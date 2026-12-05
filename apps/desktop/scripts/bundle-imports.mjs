// What a Node bundle (main, preload, host, mcp) still imports at run time. The packaged app ships no node_modules but
// @parcel/watcher (electron-builder.yml), so every other package must be inside the bundle: a package left external
// would fail only in the packaged app, at its first use, e.g. the first GitHub Copilot sign-in (D-42).
// `scripts/build.mjs` fails the build instead. Only names written out are seen (`import('x')`, `require('x')`): an
// import by a computed name (`import(name)`) can not be checked here.
import { builtinModules } from 'node:module';

const BUILTIN = new Set(builtinModules);

/** Whether the packaged app can resolve `spec` at run time: a Node built-in, or one of the `shipped` packages. */
export function resolvable(spec, shipped) {
  // `builtinModules` lists the built-ins' own subpaths (`fs/promises`); `punycode/` and the like are npm packages.
  if (spec.startsWith('node:') || BUILTIN.has(spec)) return true;
  return shipped.some((name) => spec === name || spec.startsWith(`${name}/`));
}

/**
 * The bare specifiers of a Vite/Rollup build result that the packaged app can not resolve: the chunks' external
 * imports (static and dynamic, as Rollup lists them) and what bundled CommonJS code requires at run time: Rollup's
 * `__require("…")` shim in an ES module bundle (a plain `require("…")` there is text, e.g. code a schema compiler
 * writes out), any `require("…")` in a CommonJS bundle (`.cjs`, the preload).
 */
export function unshippedImports(result, shipped) {
  const outputs = (Array.isArray(result) ? result : [result]).flatMap((r) => r?.output ?? []);
  const files = new Set(outputs.map((o) => o.fileName));
  const found = new Set();
  for (const o of outputs) {
    if (o.type !== 'chunk') continue;
    for (const spec of [...o.imports, ...o.dynamicImports]) if (!files.has(spec)) found.add(spec);
    const requires = o.fileName.endsWith('.cjs') ? /\brequire\(\s*["']([^"'./][^"']*)["']\s*\)/g : /\b__require\(\s*["']([^"'./][^"']*)["']\s*\)/g;
    for (const m of o.code.matchAll(requires)) found.add(m[1]);
  }
  return [...found].filter((spec) => !resolvable(spec, shipped)).sort();
}
