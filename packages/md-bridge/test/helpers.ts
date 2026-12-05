import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Node as PMNode } from 'prosemirror-model';
import { applyEdits } from '@gitedit/text';
import { createSchema, printChange, projectText, DEFAULT_REPO_STYLE, type PrintResult, type Projection } from '../src/index';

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
