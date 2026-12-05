import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Node as PMNode } from 'prosemirror-model';
import { scanConflicts } from '@gitedit/checks';
import { shownConflicts } from '@gitedit/render/conflicts';
import { applyEdits, DEFAULT_ENCODING, type TextEdit } from '@gitedit/text';
import { assertProjectionInSync, createCanonicalDocument, projectText, reprojectChange, type ConflictOptions, type Projection } from '../src/index';
import { EditorState, type Transaction } from 'prosemirror-state';
import { cloneDoc, print, schema } from './helpers';
import { applyOp, opArb } from './ops';

/**
 * git's conflict regions in Edit (FR-GIT-03, FR-GIT-07, FR-EDIT-02): each region the checks' finder finds (with the
 * page's marker length) is one atomic `raw_block` of kind `conflict` holding its exact bytes; the page around it is
 * projected as Read shows it (no setext heading made up by `=======`), and edits around it print as before.
 */

const finder = (o: { size?: number; conflicted?: boolean } = {}): ConflictOptions => ({
  markerSize: o.size ?? 7,
  conflicted: o.conflicted ?? false,
  regions: (doc) => shownConflicts(doc, scanConflicts(doc.text, o.size, { conflicted: o.conflicted ?? false })),
});
const project = (text: string, o?: { size?: number; conflicted?: boolean }) => projectText(text, schema, finder(o));

const CONFLICT = '<<<<<<< Updated upstream\nFrom Priya.\n=======\nFrom Maria.\n>>>>>>> Stashed changes';
const PAGE = `# Legacy\n\nIntro line\n${CONFLICT}\n\n## After\n\nText.\n`;

/** Top-level nodes as `type` (raw blocks: `type:kind`). */
const shape = (doc: PMNode) => {
  const out: string[] = [];
  doc.forEach((n) => out.push(n.type.name === 'raw_block' ? `raw_block:${String(n.attrs['kind'])}` : n.type.name));
  return out;
};
const conflictsOf = (p: Projection) => p.blocks.records.filter((r) => r.pm.type.name === 'raw_block' && r.pm.attrs['kind'] === 'conflict');

describe('git conflict regions in the projection (FR-GIT-03, FR-GIT-07)', () => {
  it('projects a region as one conflict block with its exact text, and the page around it as Read shows it', () => {
    const p = project(PAGE);
    // Regression: `=======` made the region's first version a setext heading, and the versions editable paragraphs.
    expect(shape(p.doc)).toEqual(['heading', 'paragraph', 'raw_block:conflict', 'heading', 'paragraph']);
    const [c] = conflictsOf(p);
    expect(c!.pm.attrs['source']).toBe(CONFLICT);
    expect([c!.range.from, c!.range.to]).toEqual([PAGE.indexOf(CONFLICT), PAGE.indexOf(CONFLICT) + CONFLICT.length]);
    expect(p.doc.child(1).textContent).toBe('Intro line');
    // Without the finder the markers are Markdown, as before.
    expect(shape(projectText(PAGE, schema).doc)).toContain('heading');
    expect(shape(projectText(PAGE, schema).doc).filter((t) => t === 'raw_block:conflict')).toEqual([]);
  });

  it("uses the page's marker length, and keeps markers inside fenced code as code", () => {
    const three = '# T\n\n<<< ours\nA.\n===\nB.\n>>> theirs\n';
    expect(shape(project(three, { size: 3 }).doc)).toEqual(['heading', 'raw_block:conflict']);
    expect(shape(project(three).doc)).not.toContain('raw_block:conflict');
    const example = `# T\n\n\`\`\`text\n${CONFLICT}\n\`\`\`\n`;
    expect(shape(project(example).doc)).toEqual(['heading', 'code_block']);
    // A fence opened before a region and closed in one of its versions: the region is left to Markdown.
    const cut = '```\nOur code.\n<<<<<<< HEAD\n```\n=======\nTheir text.\n>>>>>>> x\n';
    assertProjectionInSync(cut, project(cut));
    expect(project(cut).doc.child(0).type.name).toBe('code_block');
  });

  it('in a file git reports as conflicted, a marker line left without its opening is git’s; elsewhere it stays Markdown', () => {
    const opening = '# Legacy\n\nFrom Priya.\n=======\nFrom Maria.\n>>>>>>> Stashed changes\n';
    const conflicted = project(opening, { conflicted: true });
    expect(shape(conflicted.doc)).toEqual(['heading', 'paragraph', 'raw_block:conflict']);
    expect(conflictsOf(conflicted)[0]!.pm.attrs['source']).toBe('=======\nFrom Maria.\n>>>>>>> Stashed changes');
    // Not conflicted: the setext heading stays one, and only the lone closing line is git's (the checks' rule).
    expect(shape(project(opening).doc)).toEqual(['heading', 'heading', 'paragraph', 'raw_block:conflict']);
    const guards = 'Title\n=======\n\n>>>>>>>> eight levels deep\n';
    expect(shape(project(guards).doc)).toEqual(['heading', 'blockquote']);
    expect(shape(project('Title\n========\n\n>>>>>>>> eight levels deep\n', { conflicted: true }).doc)).toEqual(['heading', 'blockquote']);
  });

  it('round-trips byte for byte and prints edits around a region as before (FR-EDIT-02)', () => {
    const p = project(PAGE);
    // Every block dirty: nothing changes.
    expect(print(PAGE, p, cloneDoc(p.doc)).text).toBe(PAGE);
    // Typing in the paragraph right above the region and in the one after it.
    const out = print(PAGE, p, editParagraph(p.doc, 1, 'Intro line, edited'));
    expect(out.text).toBe(PAGE.replace('Intro line', 'Intro line, edited'));
    expect(out.result.edits.every((e) => e.to <= PAGE.indexOf(CONFLICT))).toBe(true);
    const last = p.doc.childCount - 1;
    expect(print(PAGE, p, editParagraph(p.doc, last, 'Text, edited.')).text).toBe(PAGE.replace('Text.', 'Text, edited.'));
  });

  it('deletes a selected region whole, and undo brings it back byte for byte', () => {
    const c = createCanonicalDocument({ text: PAGE, encoding: DEFAULT_ENCODING, baseBlobOid: null, conflicts: finder() });
    const before = c.projection.doc;
    const i = shape(before).indexOf('raw_block:conflict');
    c.applyTransaction(before, withoutChild(before, i));
    expect(c.text).not.toContain('<<<<<<<');
    expect(c.text).not.toContain('From Maria.');
    expect(c.text).toContain('Intro line');
    c.undo();
    expect(c.text).toBe(PAGE);
    expect(shape(c.projection.doc)).toEqual(['heading', 'paragraph', 'raw_block:conflict', 'heading', 'paragraph']);
  });
});

describe('git conflict regions and the incremental re-projection (property)', () => {
  const block = fc.constantFrom(
    CONFLICT,
    '<<<<<<< HEAD\nOurs.\n||||||| base\nBase.\n=======\nTheirs.\n>>>>>>> main',
    '>>>>>>> left over',
    'Title\n=======',
    '=======',
    'Para one\nPara two',
    '# Heading',
    '- item\n- item two',
    '> quote',
    '```\n<<<<<<< HEAD\n```',
    '```text\n=======\n```',
  );
  const piece = fc.constantFrom('<<<<<<< HEAD\n', '=======\n', '>>>>>>> x\n', '||||||| b\n', 'text\n', '\n', '```\n', '# ', '=', '>');

  it('re-projects every Source edit as a full projection would (assertProjectionInSync)', () => {
    fc.assert(
      fc.property(
        fc.array(block, { minLength: 1, maxLength: 7 }),
        fc.boolean(),
        fc.array(fc.tuple(fc.nat(), fc.nat({ max: 12 }), piece), { minLength: 1, maxLength: 5 }),
        (blocks, conflicted, edits) => {
          const opts = finder({ conflicted });
          let text = blocks.join('\n\n') + '\n';
          let p = projectText(text, schema, opts);
          assertProjectionInSync(text, p);
          for (const [at, len, insert] of edits) {
            const from = at % (text.length + 1);
            const e: TextEdit = { from, to: Math.min(text.length, from + len), insert };
            const next = applyEdits(text, [e]);
            const r = reprojectChange(p, text, [e], next, schema);
            p = { doc: r.doc, blocks: r.blocks };
            text = next;
            assertProjectionInSync(text, p);
            for (const c of conflictsOf(p)) expect(text.slice(c.range.from, c.range.to)).toBe(c.pm.attrs['source']);
          }
        },
      ),
      { numRuns: 1000 },
    );
  }, 120_000);

  it('edits a list holding a fence as without the finder on a page without marker lines', () => {
    // Regression: Enter, Enter and `/` at the end of such a list re-projected the page in full once Edit got git's
    // conflict facts (a fence can pair marker lines), which replaced the new empty paragraph and closed the slash menu.
    const text = '# T\n\n1. Step one:\n\n   ```bash\n   make\n   ```\n2. Step two.\n\nAfter.\n';
    const run = (conflicts: ConflictOptions | null) => {
      const canon = createCanonicalDocument({ text, encoding: DEFAULT_ENCODING, baseBlobOid: null, conflicts });
      let doc = canon.projection.doc;
      const out: unknown[] = [];
      const step = (edit: (tr: Transaction, end: number) => Transaction) => {
        const end = doc.child(0).nodeSize + doc.child(1).nodeSize;
        const after = edit(EditorState.create({ doc }).tr, end).doc;
        const r = canon.applyTransaction(doc, after, { userEvent: 'input' });
        out.push([r.corrective, r.reprojected.length, r.projection.doc === after, canon.text]);
        doc = r.projection.doc;
      };
      const { list_item: item, paragraph } = schema.nodes;
      step((tr, end) => tr.insert(end - 1, item!.create(null, paragraph!.create())));
      step((tr, end) => tr.delete(end - 1 - doc.child(1).lastChild!.nodeSize, end - 1).insert(end - doc.child(1).lastChild!.nodeSize, paragraph!.create()));
      step((tr, end) => tr.insertText('/', end + 1));
      return out;
    };
    const plain = run(null);
    expect(plain.at(-1)).toEqual([false, 0, true, text.replace('Step two.\n', 'Step two.\n\n/\n')]);
    for (const conflicted of [false, true]) expect(run(finder({ conflicted }))).toEqual(plain);
  });

  it('re-projects the page when a region holding a fence moves past a lone marker line (Move down)', () => {
    // Regression (found by the WYSIWYG property with a fence inside a version): the printer checked only the blocks it
    // printed, and a moved block keeps its bytes. The fence opened in the region's first version made `>>>>>>> left`
    // code for the finder; moved below it, that line is git's again, but the editor kept showing it as a quote.
    const first = '<<<<<<< HEAD\n```\nOurs.\n=======\nTheirs.\n>>>>>>> main';
    const second = '<<<<<<< HEAD\nOurs.\n||||||| base\n```\nBase.\n=======\nTheirs.\n>>>>>>> main';
    const text = `${first}\n\n>>>>>>> left\n\n${second}\n\n# Heading\n`;
    const canon = createCanonicalDocument({ text, encoding: DEFAULT_ENCODING, baseBlobOid: null, conflicts: finder() });
    const doc = canon.projection.doc;
    expect(shape(doc)).toEqual(['raw_block:conflict', 'blockquote', 'raw_block:conflict', 'heading']);
    const region = doc.child(0);
    const tr = EditorState.create({ doc }).tr.delete(0, region.nodeSize);
    tr.insert(tr.doc.child(0).nodeSize + tr.doc.child(1).nodeSize, region);
    canon.applyTransaction(doc, tr.doc, { userEvent: 'input' });
    expect(canon.text).toBe(`>>>>>>> left\n\n${second}\n\n${first}\n\n# Heading\n`);
    expect(shape(canon.projection.doc)).toEqual(['raw_block:conflict', 'raw_block:conflict', 'raw_block:conflict', 'heading']);
    assertProjectionInSync(canon.text, canon.projection);
  });

  it('re-projects a conflicted page in full while it has a lone marker line a fence far above can make code', () => {
    // Regression (found by the property above): `||||||| b` was a region in a block window, which cannot see the
    // fence the finder opens at `>```` (unclosed for its light scan), but not in the whole page.
    const opts = finder({ conflicted: true });
    const text = '> quote\n\n>```\nte\n\nPara one\nPara two\n\n||||||| b\n>>>>>> left over\n\n# Heading\n';
    const p = projectText(text, schema, opts);
    const e: TextEdit = { from: text.indexOf('>>>>>> left'), to: text.indexOf('>>>>>> left'), insert: '# ' };
    const next = applyEdits(text, [e]);
    const r = reprojectChange(p, text, [e], next, schema);
    assertProjectionInSync(next, { doc: r.doc, blocks: r.blocks });
    expect(shape(r.doc)).not.toContain('raw_block:conflict');
  });

  it('prints random WYSIWYG operations around regions without touching their bytes, and undo restores the page', () => {
    fc.assert(
      fc.property(fc.array(block, { minLength: 1, maxLength: 6 }), fc.boolean(), fc.array(opArb, { minLength: 1, maxLength: 3 }), (blocks, conflicted, ops) => {
        const text = blocks.join('\n\n') + '\n';
        const canon = createCanonicalDocument({ text, encoding: DEFAULT_ENCODING, baseBlobOid: null, conflicts: finder({ conflicted }) });
        const proj = canon.projection;
        const tr = EditorState.create({ doc: proj.doc }).tr;
        for (const op of ops) {
          try {
            applyOp(tr, op);
          } catch {
            // An operation the document does not allow (schema): skipped.
          }
        }
        if (!tr.docChanged) return;
        const result = canon.applyTransaction(proj.doc, tr.doc, { userEvent: 'input' });
        assertProjectionInSync(canon.text, canon.projection);
        // A region the operations did not delete keeps its bytes.
        const kept = new Map(result.projection.blocks.records.map((r) => [r.pm, r]));
        const bytes = conflictsOf(proj).flatMap((r) => {
          const now = kept.get(r.pm);
          return now ? [[canon.text.slice(now.range.from, now.range.to), text.slice(r.range.from, r.range.to)] as const] : [];
        });
        for (const [got, want] of bytes) expect(got).toBe(want);
        canon.undo();
        expect(canon.text).toBe(text);
      }),
      { numRuns: 500 },
    );
  }, 120_000);

  it('round-trips any page with regions byte for byte (every block dirty)', () => {
    fc.assert(
      fc.property(fc.array(block, { minLength: 1, maxLength: 8 }), fc.boolean(), (blocks, conflicted) => {
        const text = blocks.join('\n\n') + '\n';
        const p = projectText(text, schema, finder({ conflicted }));
        expect(print(text, p, cloneDoc(p.doc)).text).toBe(text);
      }),
      { numRuns: 1000 },
    );
  }, 120_000);
});

describe('changing the conflict facts of an open document (FR-GIT-03, FR-GIT-07)', () => {
  // Regression: an open editor kept the facts it was created with, so a page git came to report as conflicted (a pull
  // that overlapped) kept showing its lone marker lines as Markdown until it was opened again, and the other way round.
  it("re-projects the page with them, keeps the other blocks' nodes, and edits go on with them", () => {
    const text = '# Deploy\n\nFrom Priya.\n=======\nFrom Maria.\n>>>>>>> Stashed changes\n\nAfter.\n';
    const canon = createCanonicalDocument({ text, encoding: DEFAULT_ENCODING, baseBlobOid: null, conflicts: finder() });
    const markdown = ['heading', 'heading', 'paragraph', 'raw_block:conflict', 'paragraph'];
    const before = canon.projection.doc;
    expect(shape(before)).toEqual(markdown);
    expect(canon.setConflicts(finder({ conflicted: true }))).toBe(true);
    const after = canon.projection.doc;
    expect(shape(after)).toEqual(['heading', 'paragraph', 'raw_block:conflict', 'paragraph']);
    expect(after.firstChild).toBe(before.firstChild);
    expect(canon.text).toBe(text);
    assertProjectionInSync(text, canon.projection);
    // Equal facts change nothing; typing goes on with the new ones.
    expect(canon.setConflicts(finder({ conflicted: true }))).toBe(false);
    canon.applyTransaction(after, editParagraph(after, 3, 'After all.'), { userEvent: 'input' });
    expect(canon.text).toBe(text.replace('After.', 'After all.'));
    expect(shape(canon.projection.doc)).toEqual(['heading', 'paragraph', 'raw_block:conflict', 'paragraph']);
    assertProjectionInSync(canon.text, canon.projection);
    // Resolved: Markdown again.
    expect(canon.setConflicts(finder())).toBe(true);
    expect(shape(canon.projection.doc)).toEqual(markdown);
    expect(canon.setConflicts(null)).toBe(true);
    expect(shape(canon.projection.doc)).toEqual(['heading', 'heading', 'paragraph', 'blockquote', 'paragraph']);
  });
});

/** `doc` with the text of its top-level paragraph `i` replaced (a WYSIWYG edit of that block only). */
function editParagraph(doc: PMNode, i: number, text: string): PMNode {
  const para = doc.child(i);
  return doc.copy(doc.content.replaceChild(i, para.type.create(para.attrs, schema.text(text))));
}

/** `doc` without its top-level node `i` (a selected block deleted). */
function withoutChild(doc: PMNode, i: number): PMNode {
  const kids: PMNode[] = [];
  doc.forEach((n, _o, k) => {
    if (k !== i) kids.push(n);
  });
  return doc.copy(doc.content.cut(0, 0).append(doc.copy().type.create(null, kids).content));
}
