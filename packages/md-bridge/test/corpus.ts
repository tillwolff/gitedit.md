import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** GFM / GitHub extension examples gathered for NFR-01 (tables, task lists, strikethrough, autolinks, footnotes,
 * alerts, math, Mermaid, details, raw dialect syntax, mixed list markers, hard breaks, reference links). */
export function gfmExamples(): string[] {
  const file = fileURLToPath(new URL('./fixtures/gfm-examples.md', import.meta.url));
  return readFileSync(file, 'utf8')
    .replace(/\r\n?/g, '\n')
    .split('\n~~~~~ example ~~~~~\n')
    .map((s) => (s.endsWith('\n') ? s : s + '\n'));
}

/** Byte variants of a canonical LF text: LF, CRLF, BOM, no final newline (FR-EDIT-16). */
export function variants(lf: string): { name: string; bytes: Uint8Array }[] {
  const enc = new TextEncoder();
  const bom = (b: Uint8Array): Uint8Array => {
    const out = new Uint8Array(b.length + 3);
    out.set([0xef, 0xbb, 0xbf], 0);
    out.set(b, 3);
    return out;
  };
  const noFinal = lf.endsWith('\n') ? lf.replace(/\n+$/, '') : lf;
  return [
    { name: 'lf', bytes: enc.encode(lf) },
    { name: 'crlf', bytes: enc.encode(lf.replace(/\n/g, '\r\n')) },
    { name: 'bom', bytes: bom(enc.encode(lf)) },
    { name: 'no-final-newline', bytes: enc.encode(noFinal) },
  ];
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export interface FixtureRepo {
  readonly dir: string;
  readonly files: readonly { readonly path: string; readonly bytes: Uint8Array }[];
  dispose(): void;
}

/** Creates the design fixture repository (tools/fixture-repo) in a temp dir and reads every Markdown file. */
export async function fixtureRepo(pages = 25): Promise<FixtureRepo> {
  const root = join(tmpdir(), `mdb-fx-${process.pid}-${Date.now().toString(36)}`);
  const url = pathToFileURL(fileURLToPath(new URL('../../../tools/fixture-repo/create.mjs', import.meta.url))).href;
  const mod = (await import(/* @vite-ignore */ url)) as { createFixture(dest: string, o: object): Promise<{ layout: { repo: string } }> };
  const manifest = await mod.createFixture(root, { state: 'changes', quiet: true, force: true, pages });
  const repo = manifest.layout.repo;
  const files: { path: string; bytes: Uint8Array }[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === '.git' || name === 'node_modules') continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(md|markdown)$/i.test(name)) files.push({ path: p.slice(repo.length + 1).replace(/\\/g, '/'), bytes: new Uint8Array(readFileSync(p)) });
    }
  };
  walk(repo);
  return {
    dir: root,
    files,
    dispose: () => {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        // best effort (Windows may keep handles briefly)
      }
    },
  };
}
