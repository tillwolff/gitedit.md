import { readFileSync } from 'node:fs';
import { assert } from 'vitest';
import { fileURLToPath } from 'node:url';
import { Node as PMNode } from 'prosemirror-model';
import { applyEdits } from '@gitedit/text';
import {
  assertProjectionInSync,
  createSchema,
  printChange,
  projectText,
  semanticKey,
  DEFAULT_REPO_STYLE,
  type BlockRecord,
  type CanonicalDocument,
  type PrintResult,
  type Projection,
} from '../src/index';

export const schema = createSchema();

export interface SpecExample {
  readonly markdown: string;
  readonly section: string;
  readonly number: number;
}

/** CommonMark 0.31.2 spec examples (from the `commonmark-spec` package of @gitedit/markdown). */
export function commonmarkExamples(): SpecExample[] {
  const file = fileURLToPath(new URL('../../markdown/node_modules/commonmark-spec/spec.txt', import.meta.url));
  const data = readFileSync(file, 'utf8')
    .replace(/\r\n?/g, '\n')
    .replace(/^<!-- END TESTS -->(.|[\n])*/m, '');
  const out: SpecExample[] = [];
  let section = '';
  let n = 0;
  data.replace(
    /^`{32} example\n([\s\S]*?)^\.\n([\s\S]*?)^`{32}$|^#{1,6} *(.*)$/gm,
    (_m, md: string | undefined, _html: string | undefined, sec: string | undefined) => {
      if (sec !== undefined) section = sec;
      else {
        n++;
        out.push({ markdown: (md ?? '').replace(/→/g, '\t'), section, number: n });
      }
      return '';
    },
  );
  return out;
}

/** A structurally identical copy of a document with fresh node identities (every block becomes "dirty"). */
export function cloneDoc(doc: PMNode): PMNode {
  return PMNode.fromJSON(schema, doc.toJSON());
}

/** Prints `after` against `proj` and returns the result plus the new text. */
export function print(text: string, proj: Projection, after: PMNode, style = DEFAULT_REPO_STYLE): { result: PrintResult; text: string } {
  const result = printChange({ text, blocks: proj.blocks, before: proj.doc, after, style });
  return { result, text: applyEdits(text, result.edits) };
}

export function project(text: string): Projection {
  return projectText(text, schema);
}

/** `newBytes` is `oldBytes` (an unclosed fenced code block) plus its closing fence. */
export function closedFence(oldBytes: string, newBytes: string): boolean {
  return newBytes.startsWith(oldBytes) && /^\n[ \t]*(?:`{3,}|~{3,})$/.test(newBytes.slice(oldBytes.length)) && /^[ \t]*(?:`{3,}|~{3,})/.test(oldBytes);
}

/**
 * `newBytes` is the list `oldBytes` with other item markers (`-`/`*`/`+`, `.`/`)`), its numbers and everything else
 * unchanged: a list that an emptied paragraph left next to a list with its marker keeps apart from it that way, and
 * gets its own marker back once text separates them again (the printer's passes 3b and 3d).
 */
export function movedListMarkers(oldBytes: string, newBytes: string): boolean {
  const re = /^([ \t]*)(?:([-*+])|(\d{1,9})([.)]))(?=[ \t]|$)/;
  const a = oldBytes.split('\n');
  const b = newBytes.split('\n');
  const indent = re.exec(oldBytes)?.[1];
  if (a.length !== b.length || oldBytes === newBytes || indent === undefined) return false;
  // Only the list's own items (the indentation of its first item) change; nested lists keep their markers.
  return a.every((l, i) => {
    const m = re.exec(l);
    const n = re.exec(b[i]!);
    if (!m || !n || m[1] !== indent) return l === b[i];
    return m[1] === n[1] && m[3] === n[3] && !m[2] === !n[2] && l.slice(m[0].length) === b[i]!.slice(n[0].length);
  });
}

/** Semantic keys of the top-level blocks, without empty paragraphs. */
export function keys(doc: PMNode): string[] {
  const out: string[] = [];
  doc.forEach((c) => out.push(semanticKey(c)));
  return out.filter((k) => k !== 'p()');
}

/** Byte variants of an LF text, including mixed line endings (every third line ending is CRLF). */
export function bytesOf(lf: string, variant: number): Uint8Array {
  const enc = new TextEncoder();
  switch (variant % 4) {
    case 0:
      return enc.encode(lf);
    case 1:
      return enc.encode(lf.replace(/\n/g, '\r\n'));
    case 2: {
      const b = enc.encode(lf);
      const out = new Uint8Array(b.length + 3);
      out.set([0xef, 0xbb, 0xbf]);
      out.set(b, 3);
      return out;
    }
    default: {
      let k = 0;
      return enc.encode(lf.replace(/\n/g, () => (k++ % 3 === 2 ? '\r\n' : '\n')));
    }
  }
}

/** Asserts that the canonical projection is in sync with its text and means what a fresh parse means. */
export function checkSync(canon: CanonicalDocument, label: string): Projection {
  const proj = canon.projection;
  try {
    assertProjectionInSync(canon.text, proj);
  } catch (e) {
    throw new Error(`${label}: ${(e as Error).message} ${JSON.stringify((e as { details?: unknown }).details)}\n${JSON.stringify(canon.text)}`, { cause: e });
  }
  assert.deepEqual(keys(proj.doc), keys(project(canon.text).doc), label);
  return proj;
}

/** Blocks whose node did not change keep their bytes, and so do the gaps between such neighbours. */
export function checkLocality(oldText: string, oldProj: Projection, newText: string, newProj: Projection, label: string): void {
  const oldRecs = oldProj.blocks.records;
  const newRecs = newProj.blocks.records;
  const newByPm = new Map<unknown, BlockRecord>();
  for (const r of newRecs) newByPm.set(r.pm, r);
  let prev: [BlockRecord, BlockRecord] | null = null;
  for (const r of oldRecs) {
    const n = newByPm.get(r.pm);
    if (!n) {
      prev = null;
      continue;
    }
    const oldBytes = oldText.slice(r.range.from, r.range.to);
    const newBytes = newText.slice(n.range.from, n.range.to);
    // The one change an untouched block may get: an unclosed fence at the end of the file is closed when a block
    // is added after it.
    if (!closedFence(oldBytes, newBytes) && !movedListMarkers(oldBytes, newBytes)) assert.equal(newBytes, oldBytes, `untouched block (${label})`);
    if (prev) {
      const po: BlockRecord = prev[0];
      const pn: BlockRecord = prev[1];
      // Phantom (empty) paragraphs have no bytes: the gap next to one means nothing.
      const phantom = po.range.from === po.range.to || r.range.from === r.range.to;
      if (!phantom && oldRecs[oldRecs.indexOf(po) + 1] === r && newRecs[newRecs.indexOf(pn) + 1] === n) {
        assert.equal(newText.slice(pn.range.to, n.range.from), oldText.slice(po.range.to, r.range.from), `gap (${label})`);
      }
    }
    prev = [r, n];
  }
}
