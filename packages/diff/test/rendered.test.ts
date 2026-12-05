import { describe, expect, it } from 'vitest';
import {
  FRONT_MATTER_CHANGE_ID,
  diffMarkdown,
  expandRenderedFold,
  formatWordDiff,
  pairRenderedForSplit,
  runsForSide,
  toRenderedDiffBlocks,
  type DiffNode,
  type InlineDetail,
  type RenderedDiffBlock,
  type TableDetail,
} from '../src/index';
import { describe1, fixture, kinds } from './helpers';

const blocks = (a: string | null, b: string | null, o: Parameters<typeof diffMarkdown>[2] = {}, collapse = false) =>
  toRenderedDiffBlocks(diffMarkdown(a, b, o), { collapseUnchanged: collapse }).map(describe1);

const inline = (n: DiffNode | undefined) =>
  formatWordDiff((n!.detail as InlineDetail).tokens.map((t) => ({ op: t.op === 'insert' ? 'add' : t.op === 'delete' ? 'del' : '', text: t.text })));

describe('block alignment (IMPLEMENTATION 3.6 step 3)', () => {
  it('keeps unchanged pages equal and gives stable ids', () => {
    const t = '# Title\n\nOne.\n\nTwo.\n';
    const d = diffMarkdown(t, t);
    expect(d.changes).toEqual([]);
    expect(d.stats).toEqual({ inserted: 0, deleted: 0, modified: 0, moved: 0 });
    expect(d.root.map((n) => n.id)).toEqual(['n0', 'n1', 'n2']);
    expect(diffMarkdown(t, t).root.map((n) => n.id)).toEqual(d.root.map((n) => n.id));
  });

  it('finds inserted, deleted and modified blocks', () => {
    const a = '# Guide\n\nFirst paragraph about deploys.\n\nSecond paragraph that goes away.\n\nThird paragraph about rollbacks and alerts.\n';
    const b = '# Guide\n\nFirst paragraph about deploys.\n\nA brand new paragraph.\n\nThird paragraph about quick rollbacks and alerts.\n';
    const d = diffMarkdown(a, b);
    expect(kinds(d.root)).toEqual(['equal heading', 'equal paragraph', 'deleted paragraph', 'inserted paragraph', 'modified paragraph']);
    expect(inline(d.root[4])).toBe('Third paragraph about {+quick +}rollbacks and alerts.');
    expect(d.stats).toEqual({ inserted: 1, deleted: 1, modified: 1, moved: 0 });
    // A deletion followed by an insertion is one change; the modified paragraph another.
    expect(d.groups).toEqual([['o2', 'n2'], ['n3']]);
  });

  it('pairs modified blocks by similarity and keeps order (θ = 0.5)', () => {
    const a = 'Alpha beta gamma delta epsilon.\n\nCompletely different text here.\n';
    const b = 'Alpha beta gamma delta zeta.\n\nNothing in common with before.\n';
    expect(kinds(diffMarkdown(a, b).root)).toEqual(['modified paragraph', 'deleted paragraph', 'inserted paragraph']);
    // A higher threshold refuses the weak pair.
    expect(kinds(diffMarkdown(a, b, { similarityThreshold: 0.9 }).root)).toEqual([
      'deleted paragraph',
      'deleted paragraph',
      'inserted paragraph',
      'inserted paragraph',
    ]);
  });

  it('detects moved blocks (equal hashes deleted in one place and inserted in another)', () => {
    const a = '## Alpha\n\nSection A text that is long enough.\n\n## Beta\n\nSection B text that is long enough.\n\n## Gamma\n\nSection C text.\n';
    const b = '## Beta\n\nSection B text that is long enough.\n\n## Gamma\n\nSection C text.\n\n## Alpha\n\nSection A text that is long enough.\n';
    const d = diffMarkdown(a, b);
    const moved = d.root.filter((n) => n.kind === 'moved');
    expect(moved.map((n) => `${n.move} ${n.blockKind}`)).toEqual(['from heading', 'from paragraph', 'to heading', 'to paragraph']);
    const from = moved[0]!;
    const to = moved[2]!;
    expect(from.movedPeer).toBe(to.id);
    expect(to.movedPeer).toBe(from.id);
    expect(to.old?.blockId).toBe('b0');
    expect(d.stats.moved).toBe(2);
    const view = toRenderedDiffBlocks(d, { collapseUnchanged: false });
    expect(view.filter((v) => v.moved).map((v) => `${v.moved} ${v.change} ${v.srLabel}`)).toEqual([
      'from del Moved heading, old position',
      'from del Moved paragraph, old position',
      'to add Moved heading, new position',
      'to add Moved paragraph, new position',
    ]);
  });

  it('treats a reflowed paragraph as unchanged with ignore-whitespace (normHash), as modified without', () => {
    const a = 'Intro.\n\nThis paragraph is wrapped\nat a short width so it reflows.\n\nEnd.\n';
    const b = 'Intro.\n\nThis paragraph is wrapped at a short\nwidth so it reflows.\n\nEnd.\n';
    const plain = diffMarkdown(a, b);
    expect(kinds(plain.root)).toEqual(['equal paragraph', 'modified paragraph', 'equal paragraph']);
    // Rendering collapses whitespace: the word diff of a reflow shows no change.
    expect((plain.root[1]!.detail as InlineDetail).tokens.every((t) => t.op === 'equal')).toBe(true);
    const ws = diffMarkdown(a, b, { ignoreWhitespace: true });
    expect(kinds(ws.root)).toEqual(['equal paragraph', 'equal paragraph', 'equal paragraph']);
    expect(ws.changes).toEqual([]);
    expect(ws.ignoreWhitespace).toBe(true);
  });

  it('diffs containers recursively: list items, nested lists, task items, blockquotes', () => {
    const a = '- one\n- two\n  - nested a\n  - nested b\n- [ ] task\n\n> quoted text here\n> and more\n';
    const b = '- one\n- two\n  - nested a\n  - nested b changed\n  - nested c\n- [x] task\n\n> quoted text here\n> and more words\n';
    const d = diffMarkdown(a, b);
    expect(kinds(d.root)).toEqual([
      'modified list',
      '  equal listItem',
      '    equal paragraph',
      '  modified listItem',
      '    equal paragraph',
      '    modified list',
      '      equal listItem',
      '        equal paragraph',
      '      modified listItem',
      '        modified paragraph',
      '      inserted listItem',
      '        inserted paragraph',
      '  modified listItem',
      '    equal paragraph',
      'modified blockquote',
      '  modified paragraph',
    ]);
    expect(blocks(a, b)).toEqual([
      'li0 - same one',
      'li0 - same two',
      'li1 - same nested a',
      'li1 - mod nested b{+ changed+}',
      'li1 - add {+nested c+}',
      'li0 - mod task',
      'paragraph mod quoted text here and more{+ words+}',
    ]);
    const view = toRenderedDiffBlocks(d, { collapseUnchanged: false });
    expect(view.find((v) => v.type === 'listItem' && v.change === 'mod' && v.marker === '-' && v.depth === 0 && v.checked !== undefined)).toMatchObject({
      checked: true,
    });
    expect(view[view.length - 1]).toMatchObject({ quote: 1 });
  });

  it('ignores renumbering of ordered lists (list item hashes exclude the marker)', () => {
    const a = '1. alpha\n2. beta\n3. gamma\n';
    const b = '1. new first\n2. alpha\n3. beta\n4. gamma\n';
    const d = diffMarkdown(a, b);
    expect(kinds(d.root)).toEqual([
      'modified list',
      '  inserted listItem',
      '    inserted paragraph',
      '  equal listItem',
      '    equal paragraph',
      '  equal listItem',
      '    equal paragraph',
      '  equal listItem',
      '    equal paragraph',
    ]);
    expect(blocks(a, b)).toEqual(['li0 1. add {+new first+}', 'li0 2. same alpha', 'li0 3. same beta', 'li0 4. same gamma']);
  });

  it('handles added and deleted pages', () => {
    expect(blocks(null, '# New\n\nText.\n')).toEqual(['h1 add {+New+}', 'paragraph add {+Text.+}']);
    expect(blocks('# Old\n', null)).toEqual(['h1 del [-Old-]']);
    const d = diffMarkdown(null, '# New\n');
    expect(d.old).toBeUndefined();
    expect(d.new?.rev).toBe('new');
  });

  it('honours the abort signal', () => {
    const ac = new AbortController();
    ac.abort();
    expect(() => diffMarkdown('a\n', 'b\n', { signal: ac.signal })).toThrow(expect.objectContaining({ code: 'CANCELLED' }));
  });
});

describe('inline word diff (step 4)', () => {
  const para = (a: string, b: string) => inline(diffMarkdown(a, b).root[0]);

  it('diffs words and keeps punctuation and whitespace natural', () => {
    expect(para('Publishes events to the queue.', 'Publishes events to the event bus.')).toBe('Publishes events to the [-queue-]{+event bus+}.');
    expect(para('Watch the deploy job in CI.', 'Watch the deploy job in CI. It takes about 8 minutes.')).toBe(
      'Watch the deploy job in CI.{+ It takes about 8 minutes.+}',
    );
  });

  it('carries mark stacks; a partly changed word is replaced as a whole, a pure format change is `format`', () => {
    const d = diffMarkdown('Watch the deploy job in CI.', 'Watch the **deploy-staging** job in CI.');
    const tokens = (d.root[0]!.detail as InlineDetail).tokens;
    expect(tokens.map((t) => `${t.op}:${t.text}:${t.marks.join('+')}`)).toEqual([
      'equal:Watch the :',
      'delete:deploy:',
      'insert:deploy-staging:strong',
      'equal: job in CI.:',
    ]);
    const f = diffMarkdown('Use the **hotfix** process.', 'Use the _hotfix_ process.');
    const ft = (f.root[0]!.detail as InlineDetail).tokens;
    expect(ft.find((t) => t.op === 'format')).toMatchObject({ text: 'hotfix', marks: ['em'], oldMarks: ['strong'] });
    const runs = toRenderedDiffBlocks(f, { collapseUnchanged: false })[0]!;
    expect('runs' in runs && runs.runs.filter((r) => r.format).map((r) => `${r.op}:${r.kind}`)).toEqual(['del:strong', 'add:em']);
  });

  it('shows a changed link target as a format change', () => {
    const d = diffMarkdown('See [the runbook](a.md) now.', 'See [the runbook](b.md) now.');
    const t = (d.root[0]!.detail as InlineDetail).tokens.filter((x) => x.op === 'format');
    expect(t.map((x) => `${x.text}:${x.oldHref}→${x.href}`)).toEqual(['the runbook:a.md→b.md']);
  });

  it('keeps inline code, math and images atomic', () => {
    const d = diffMarkdown(
      'Keep $p_{95}$ below $300\\,\\text{ms}$ for all public endpoints, run it as `deployer` from the release machine and see ![x](a.png) for the details.',
      'Keep $p_{95}$ below $250\\,\\text{ms}$ for all public endpoints, run it as `deployer-2` from the release machine and see ![x](b.png) for the details.',
    );
    const tokens = (d.root[0]!.detail as InlineDetail).tokens;
    const changed = tokens.filter((t) => t.op !== 'equal').map((t) => `${t.op}:${t.atom ?? 'text'}:${t.text}`);
    expect(changed).toEqual([
      'delete:math:300\\,\\text{ms}',
      'insert:math:250\\,\\text{ms}',
      'delete:code:deployer',
      'insert:code:deployer-2',
      'delete:image:x',
      'insert:image:x',
    ]);
  });

  it('segments CJK text into words (Intl.Segmenter)', () => {
    expect(para('我喜欢吃苹果。', '我喜欢吃香蕉。')).toBe('我喜欢吃[-苹果-]{+香蕉+}。');
    expect(para('日本語のテキストを比較します。', '日本語の文章を比較します。')).toMatch(/^日本語の\[-.+-\]\{\+.+\+\}を比較します。$/);
  });

  it('turns `@payments` into `@billing-team` as one replacement (leading sigil)', () => {
    expect(para('Owner @payments here', 'Owner @billing-team here')).toBe('Owner [-@payments-]{+@billing-team+} here');
  });
});

describe('tables (FR-DIFF-07)', () => {
  it('diffs at cell level with header-aligned columns and block-like rows (Compare board)', () => {
    const d = diffMarkdown(fixture('backend.old.md'), fixture('backend.new.md'));
    const table = d.root.find((n) => n.blockKind === 'table')!;
    expect(table.kind).toBe('modified');
    const detail = table.detail as TableDetail;
    expect(detail.columns.map((c) => `${c.op}:${c.header}`)).toEqual(['equal:Service', 'equal:Owner', 'equal:Replicas', 'equal:Regions']);
    const view = toRenderedDiffBlocks(d, { collapseUnchanged: false }).find((b) => b.type === 'table')!;
    expect(describe1(view)).toBe(
      'table mod same:api|@platform-team|[-3-]{+4+}|eu-west / same:billing|[-@payments-]{+@billing-team+}|2|eu-west / del:[-legacy-cron-]|[-@platform-team-]|[-1-]|[-eu-west-] / add:{+search+}|{+@search-team+}|{+2+}|{+eu-west, us-east+} / same:worker|@platform-team|[-6-]{+8+}|eu-west{+, us-east+}',
    );
  });

  it('handles inserted, deleted and renamed columns', () => {
    const a = '| Name | Size |\n| --- | --- |\n| a | 1 |\n| b | 2 |\n';
    const b = '| Name | Owner | Bytes |\n| --- | --- | ---: |\n| a | x | 1 |\n| b | y | 2 |\n';
    const d = diffMarkdown(a, b);
    const t = d.root[0]!.detail as TableDetail;
    expect(t.columns.map((c) => `${c.op}:${c.header}:${c.align}`)).toEqual(['equal:Name:null', 'insert:Owner:null', 'equal:Bytes:right']);
    expect(t.head!.map((h) => formatWordDiff(h.tokens.map((x) => ({ op: x.op === 'insert' ? 'add' : x.op === 'delete' ? 'del' : '', text: x.text }))))).toEqual(
      ['Name', '{+Owner+}', '[-Size-]{+Bytes+}'],
    );
    expect(t.rows.map((r) => r.op)).toEqual(['modified', 'modified']);
  });
});

describe('code, Mermaid, math, images, front matter', () => {
  it('diffs code blocks by line with words inside changed lines', () => {
    const a = '```ts\nconst a = 1;\nconst b = 2;\nreturn a + b;\n```\n';
    const b = '```ts\nconst a = 1;\nconst b = 3;\nreturn a + b;\n```\n';
    expect(blocks(a, b)).toEqual(['code mod =const a = 1; / delconst b = [-2-]; / addconst b = {+3+}; / =return a + b;']);
  });

  it('gives Mermaid and math blocks before/after sources plus a source line diff (FR-DIFF-08)', () => {
    const a = '```mermaid\nflowchart LR\n  a --> b\n```\n\n$$\nx = 1\n$$\n';
    const b = '```mermaid\nflowchart LR\n  a --> c\n```\n\n$$\nx = 2\n$$\n';
    const d = diffMarkdown(a, b);
    expect(d.root.map((n) => `${n.kind} ${n.blockKind} ${n.detail?.type}`)).toEqual(['modified mermaid visual', 'modified math visual']);
    const view = toRenderedDiffBlocks(d, { collapseUnchanged: false });
    expect(view[0]).toMatchObject({ type: 'mermaid', change: 'mod', oldSource: 'flowchart LR\n  a --> b', newSource: 'flowchart LR\n  a --> c' });
    expect(view[1]).toMatchObject({ type: 'math', change: 'mod', oldTex: 'x = 1', newTex: 'x = 2' });
    const src = (d.root[0]!.detail as { source?: { lines: { op: string }[] } }).source!;
    expect(src.lines.map((l) => l.op)).toEqual(['equal', 'delete', 'insert']);
  });

  it('gives image blocks old and new sources for the image diff (FR-DIFF-09, component deferred)', () => {
    expect(blocks('![Diagram](a.png)\n', '![Diagram](b.png)\n')).toEqual(['image mod a.png→b.png']);
  });

  it('diffs front matter into a property table (FR-DIFF-10)', () => {
    const a = '---\ntitle: Deploy\nstatus: draft\ntags: [a, b]\nold: x\n---\n\nText.\n';
    const b = '---\ntitle: Deploy\nstatus: published\ntags: [a, b, c]\nowner: "@team"\n---\n\nText.\n';
    const d = diffMarkdown(a, b);
    expect(d.frontMatter).toEqual([
      { key: 'title', op: 'equal', old: 'Deploy', new: 'Deploy' },
      { key: 'status', op: 'modified', old: 'draft', new: 'published' },
      { key: 'tags', op: 'modified', old: 'a, b', new: 'a, b, c' },
      { key: 'old', op: 'delete', old: 'x' },
      { key: 'owner', op: 'insert', new: '@team' },
    ]);
    expect(d.changes[0]).toBe(FRONT_MATTER_CHANGE_ID);
    expect(diffMarkdown('Text.\n', 'Text.\n').frontMatter).toBeNull();
    // Invalid YAML falls back to key: value lines.
    expect(diffMarkdown('---\na: [\n---\n', '---\na: [x\n---\n').frontMatter).toEqual([{ key: 'a', op: 'modified', old: '[', new: '[x' }]);
  });
});

describe('view model (Changes.md / Compare.md §2.2)', () => {
  it('reproduces the Compare board rendered blocks, change count and split rows', () => {
    const d = diffMarkdown(fixture('backend.old.md'), fixture('backend.new.md'));
    const view = toRenderedDiffBlocks(d);
    expect(view.map(describe1)).toEqual([
      'h1 same Backend services',
      'paragraph mod The API is a set of stateless services behind the gateway. Each service owns its tables and publishes events to the [-queue-]{+event bus+}.',
      'h2 same Scaling',
      'paragraph same Workers pull jobs from the queue. We size the pool with:',
      'math mod',
      'paragraph add {+where +}{+c+}{+ is the number of jobs a worker runs in parallel.+}',
      'paragraph mod Keep p_{95} latency below [-300\\,\\text{ms}-]{+250\\,\\text{ms}+} for all public endpoints.',
      expect.stringMatching(/^table mod /),
      'paragraph del [-Scale billing manually before month-end runs.-]',
      'paragraph add {+Billing scales automatically since September.+}',
    ]);
    expect(d.changes).toHaveLength(6); // "1 of 6"
    const split = pairRenderedForSplit(view).map((r) => (r.kind === 'full' ? 'full' : `${r.old?.change ?? '_'}|${r.new?.change ?? '_'}`));
    // Block 6 has a hatched empty old side; blocks 9 and 10 share one row.
    expect(split).toEqual(['same|same', 'mod|mod', 'same|same', 'same|same', 'mod|mod', '_|add', 'mod|mod', 'mod|mod', 'del|add']);
    const math = view.find((b) => b.type === 'math')!;
    expect(math).toMatchObject({
      oldTex: '\\text{throughput} = \\frac{N_{\\text{workers}}}{t_{\\text{job}}}',
      newTex: '\\text{throughput} = \\frac{N_{\\text{workers}} \\cdot c}{t_{\\text{job}}}',
    });
  });

  it('reproduces the Changes board rendered blocks, folds and "1 of 3"', () => {
    const d = diffMarkdown(fixture('deploy.head.md'), fixture('deploy.staged.md'));
    const view = toRenderedDiffBlocks(d);
    expect(view.map(describe1).slice(0, 11)).toEqual([
      'h1 same Deploy to production',
      'paragraph mod This guide walks through shipping a release{+ of the platform, from a merged pull request to production+}. It takes about 20 minutes and needs the deployer role.',
      'alert same Deploys are frozen on Fridays after 14:00 UTC. Use the hotfix process instead.',
      'h2 add {+Pipeline+}',
      'paragraph add {+Every tag runs through the same pipeline. Staging must pass the smoke tests before production is updated.+}',
      'mermaid add',
      'h2 same Deploy steps',
      'li0 1. same Tag the release from main and push the tag:',
      'fold 1 unchanged code block',
      'li0 2. mod Watch the [-deploy-]{+deploy-staging+} job in CI.{+ It takes about 8 minutes.+}',
      'li0 3. same Run the smoke tests against staging.',
    ]);
    expect(d.changes).toHaveLength(3);
    expect(d.groups[1]).toHaveLength(3); // Pipeline heading, paragraph and diagram are one change
    const alert = view[2]!;
    expect(alert).toMatchObject({ type: 'alert', alertType: 'WARNING' });
    const li2 = view[9]! as Extract<RenderedDiffBlock, { type: 'listItem' }>;
    expect(
      runsForSide(li2.runs, 'old')
        .map((r) => r.text)
        .join(''),
    ).toBe('Watch the deploy job in CI.');
    expect(runsForSide(li2.runs, 'new').map((r) => `${r.kind}:${r.text}`)).toEqual([
      'text:Watch the ',
      'strong:deploy-staging',
      'text: job in CI.',
      'text: It takes about 8 minutes.',
    ]);
    // The fold holds the hidden block for "expand".
    const fold = view[8]! as Extract<RenderedDiffBlock, { type: 'fold' }>;
    expect(fold.blocks?.map((b) => b.type)).toEqual(['code']);
    expect(expandRenderedFold(view, fold.id)[8]).toMatchObject({ type: 'code', nest: 1 });
    // Split: Pipeline blocks have a hatched old side; the fold spans both columns.
    const split = pairRenderedForSplit(view);
    expect(split.slice(3, 6).map((r) => (r.kind === 'pair' ? r.old : 'full'))).toEqual([null, null, null]);
    expect(split[8]).toMatchObject({ kind: 'full' });
  });

  it('labels changed blocks for screen readers (NFR-11) and folds runs of unchanged blocks', () => {
    const many = Array.from({ length: 6 }, (_, i) => `Paragraph number ${i}.`).join('\n\n');
    const view = toRenderedDiffBlocks(diffMarkdown(`${many}\n\nLast one.\n`, `${many}\n\nLast one, edited.\n`));
    expect(view.map((b) => (b.type === 'fold' ? b.label : `${b.change}:${b.srLabel ?? ''}`))).toEqual([
      '5 unchanged paragraphs',
      'same:',
      'mod:Changed paragraph',
    ]);
    expect(toRenderedDiffBlocks(diffMarkdown(`${many}\n`, `${many}\n`), { collapseUnchanged: true }).map((b) => b.type)).toEqual(['fold']);
  });
});
