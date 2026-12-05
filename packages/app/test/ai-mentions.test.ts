import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  findSection,
  mentionAt,
  mentionScore,
  mentionsInText,
  pageSections,
  previewOf,
  rangeLabel,
  rankMentions,
  typedMentionPaths,
} from '../src/services/ai/mentions';
import { useAiUiStore } from '../src/ai/store';
import type { AiMentionCandidate } from '../src/services/types';

/** The helpers behind `@` and `#` in the chat's message box (FR-AI-44). */

const PAGE = [
  '---',
  'title: Deploy',
  '---',
  '',
  '# Deploy to production',
  '',
  'Intro.',
  '',
  '## Pipeline',
  '',
  'Every tag runs.',
  '',
  '```md',
  '## Not a heading',
  '```',
  '',
  '### Smoke tests',
  '',
  'Run them.',
  '',
  '## Roll *back*',
  '',
  'Setext',
  '------',
  '',
  'Last.',
  '',
].join('\n');

const cand = (label: string, path: string, kind: AiMentionCandidate['kind'] = 'file'): AiMentionCandidate => ({
  kind,
  label,
  path,
  token: `@${path}`,
  detail: null,
});

describe('mentions (FR-AI-44)', () => {
  it('finds the sections of a page with their lines and extents; code blocks hold no headings', () => {
    const s = pageSections(PAGE);
    expect(s.map((x) => [x.heading, x.level, x.line])).toEqual([
      ['Deploy to production', 1, 5],
      ['Pipeline', 2, 9],
      ['Smoke tests', 3, 17],
      ['Roll back', 2, 21],
      ['Setext', 2, 23],
    ]);
    // A section runs to the next heading of its level or higher: Pipeline includes Smoke tests.
    const pipeline = s[1]!;
    expect(PAGE.slice(pipeline.from, pipeline.to)).toContain('### Smoke tests');
    expect(PAGE.slice(pipeline.from, pipeline.to)).not.toContain('Roll');
    expect(s[0]!.to).toBe(PAGE.length);
    expect(PAGE.slice(s[4]!.from, s[4]!.to)).toBe('Setext\n------\n\nLast.\n');
  });

  it('finds a mentioned section by its line, else by its heading', () => {
    const s = pageSections(PAGE);
    expect(findSection(s, { heading: 'Pipeline', line: 9 })?.line).toBe(9);
    // The heading moved: found by its text.
    expect(findSection(s, { heading: 'Pipeline', line: 3 })?.line).toBe(9);
    expect(findSection(s, { heading: 'Gone', line: 9 })).toBeNull();
  });

  it('knows the headings a section is below and hashes its own text', () => {
    const s = pageSections(PAGE);
    expect(s.map((x) => [x.heading, x.parents])).toEqual([
      ['Deploy to production', []],
      ['Pipeline', ['Deploy to production']],
      ['Smoke tests', ['Deploy to production', 'Pipeline']],
      ['Roll back', ['Deploy to production']],
      ['Setext', ['Deploy to production']],
    ]);
    // Its own text runs to the next heading of any level: a change in "Smoke tests" leaves the hash of "Pipeline".
    const edited = pageSections(PAGE.replace('Run them.', 'Run them twice.'));
    expect(edited[1]!.hash).toBe(s[1]!.hash);
    expect(edited[2]!.hash).not.toBe(s[2]!.hash);
    expect(new Set(s.map((x) => x.hash)).size).toBe(s.length);
  });

  it('finds the chosen one of two headings with the same text after lines were added above it', () => {
    const page = (...top: string[]) =>
      [...top, '# Guide', '', '## Example', '', 'FIRST EXAMPLE BODY', '', '## Example', '', 'SECOND EXAMPLE BODY', ''].join('\n');
    expect(pageSections(page()).map((x) => [x.heading, x.line])).toEqual([
      ['Guide', 1],
      ['Example', 3],
      ['Example', 7],
    ]);
    const moved = pageSections(page('A line added above.', ''));
    // Regression: line 7 no longer held a heading, and the first "Example" was sent as the one the user chose.
    expect(findSection(moved, { heading: 'Example', line: 7, occurrence: 1, twins: 2 })?.line).toBe(9);
    expect(findSection(moved, { heading: 'Example', line: 3, occurrence: 0, twins: 2 })?.line).toBe(5);
    // Without the occurrence (a mention chosen before it was kept): the twin nearest the old line.
    expect(findSection(pageSections(page('A line added above.')), { heading: 'Example', line: 7 })?.line).toBe(8);
    // Still on its line: that one.
    const same = pageSections(page());
    expect(findSection(same, { heading: 'Example', line: 7, occurrence: 1, twins: 2 })?.line).toBe(7);
    // Shifted onto the other twin's old line: the occurrence decides.
    const shifted = pageSections(page('1', '2', '3', '4'));
    expect(shifted.filter((x) => x.heading === 'Example').map((x) => x.line)).toEqual([7, 11]);
    expect(findSection(shifted, { heading: 'Example', line: 7, occurrence: 1, twins: 2 })?.line).toBe(11);
  });

  it('finds the chosen one of headings with the same text after another of them was added or removed above it', () => {
    /** What a mention keeps of the section on `line` of `text` (as the mention list offers it). */
    const chosen = (text: string, line: number) => {
      const all = pageSections(text);
      const s = all.find((x) => x.line === line)!;
      const twins = all.filter((x) => x.heading === s.heading);
      return { heading: s.heading, line, occurrence: twins.indexOf(s), twins: twins.length, parents: s.parents, hash: s.hash };
    };
    const body = (text: string, s: { from: number; to: number } | null) => (s ? text.slice(s.from, s.to) : null);

    // Removed: the first of three twins (with its blank line). Regression: the index still said "the second", and the
    // third one was sent.
    const three = ['# G', '', '## Example', '', 'ONE', '', '## Example', '', 'TWO', '', '## Example', '', 'THREE', ''];
    const second = chosen(three.join('\n'), 7);
    const removed = [...three.slice(0, 2), ...three.slice(4)].join('\n');
    expect(
      pageSections(removed)
        .filter((x) => x.heading === 'Example')
        .map((x) => x.line),
    ).toEqual([5, 9]);
    expect(body(removed, findSection(pageSections(removed), second))).toBe('## Example\n\nTWO\n\n');
    // Its own text edited too: the index does not count (there are fewer of them now), so the nearest line decides, the
    // first of two as near (as before the index was kept).
    const rewritten = removed.replace('TWO', 'TWO, edited');
    expect(body(rewritten, findSection(pageSections(rewritten), second))).toBe('## Example\n\nTWO, edited\n\n');

    // Added: a new release with its own "Fixed" on top of a changelog. Regression: the chosen line now held the
    // "Fixed" of the release below the new one, which was sent.
    const log = ['# Changelog', '', '## 1.2.0', '', '### Fixed', '', '- a', '', '## 1.1.0', '', '### Fixed', '', '- b', ''];
    const older = chosen(log.join('\n'), 11);
    expect(older.parents).toEqual(['Changelog', '1.1.0']);
    const added = [...log.slice(0, 2), '## 1.3.0', '', '### Fixed', '', '- c', '', ...log.slice(2)].join('\n');
    expect(
      pageSections(added)
        .filter((x) => x.heading === 'Fixed')
        .map((x) => x.line),
    ).toEqual([5, 11, 17]);
    expect(body(added, findSection(pageSections(added), older))).toBe('### Fixed\n\n- b\n');
    // The same releases with the same fixes: told apart by the release they are below.
    const same = added.replace('- a', '- b').replace('- c', '- b');
    expect(findSection(pageSections(same), older)?.line).toBe(17);
    // A single "Fixed" when it was chosen, and a new release with its own on top: still the one chosen.
    const single = ['# Changelog', '', '## 1.1.0', '', '### Fixed', '', '- b', ''];
    const only = chosen(single.join('\n'), 5);
    const grown = [...single.slice(0, 2), '## 1.2.0', '', '### Fixed', '', '- a', '', ...single.slice(2)].join('\n');
    const { occurrence: _o, twins: _t, ...offered } = only;
    expect(findSection(pageSections(grown), offered)?.line).toBe(11);
  });

  it('finds the chosen one of headings with the same own text after text was written in it', () => {
    // Two "Example" sections that start with a sub-heading have the same own text, as do two with the same placeholder.
    const api = ['# API', '', '## Example', '', '### Request', '', 'GET /users', '', '## Example', '', '### Request', '', 'GET /orders', ''];
    const all = pageSections(api.join('\n'));
    const s = all.filter((x) => x.heading === 'Example')[1]!;
    expect(s.hash).toBe(all.find((x) => x.heading === 'Example')!.hash);
    const target = { heading: 'Example', line: s.line, occurrence: 1, twins: 2, parents: s.parents, hash: s.hash };
    const edited = [...api.slice(0, 10), 'Lists the orders.', '', ...api.slice(10)].join('\n');
    // Regression: the other one still had the text the chosen one had, and was found instead.
    const found = findSection(pageSections(edited), target)!;
    expect(edited.slice(found.from, found.to)).toContain('GET /orders');
  });

  it('ranks exact and prefix matches first, then words, then letters in order', () => {
    const list = [
      cand('testing.md', 'docs/guides/testing.md'),
      cand('contract-tests.md', 'docs/api/contract-tests.md'),
      cand('deploy.md', 'docs/guides/deploy.md'),
    ];
    expect(rankMentions(list, 'test', 10).map((c) => c.label)).toEqual(['testing.md', 'contract-tests.md']);
    expect(rankMentions(list, 'dply', 10).map((c) => c.label)).toEqual(['deploy.md']);
    expect(rankMentions(list, 'guides', 10).map((c) => c.label)).toEqual(['testing.md', 'deploy.md']);
    expect(rankMentions(list, 'zzz', 10)).toEqual([]);
    // An empty query keeps the order.
    expect(rankMentions(list, '', 2).map((c) => c.label)).toEqual(['testing.md', 'contract-tests.md']);
    // Sections match by their heading only.
    expect(mentionScore({ kind: 'section', label: 'Smoke tests', path: 'docs/guides/deploy.md' }, 'deploy')).toBeNull();
  });

  it('never returns more than the limit, and only candidates that match', () => {
    fc.assert(
      fc.property(fc.array(fc.tuple(fc.string(), fc.string()), { maxLength: 30 }), fc.string(), fc.nat(40), (pairs, query, limit) => {
        const list = pairs.map(([l, p]) => cand(l, p));
        const out = rankMentions(list, query, limit);
        expect(out.length).toBeLessThanOrEqual(limit);
        for (const c of out) expect(mentionScore(c, query)).not.toBeNull();
      }),
    );
  });

  it('reads @path typed by hand, without trailing punctuation, and not inside e-mail addresses', () => {
    expect(typedMentionPaths('Compare @docs/a.md, (@b.md) and mail me@example.com.')).toEqual([
      { token: '@docs/a.md', path: 'docs/a.md' },
      { token: '@b.md', path: 'b.md' },
    ]);
    expect(typedMentionPaths('@guides/ please')).toEqual([{ token: '@guides/', path: 'guides/' }]);
  });

  it('keeps a chosen mention only while its token is in the text as a whole mention', () => {
    const folder = { token: '@docs/guides/', kind: 'folder', path: 'docs/guides' } as const;
    const file = { token: '@docs/guides/deploy.md', kind: 'file', path: 'docs/guides/deploy.md' } as const;
    const install = { token: '#Install', kind: 'section', path: 'docs/setup.md', heading: 'Install', line: 3 } as const;
    const windows = { token: '#Install on Windows', kind: 'section', path: 'docs/setup.md', heading: 'Install on Windows', line: 9 } as const;
    // Regression: the folder's token is the start of the file's, so the folder went with the message too.
    expect(mentionsInText('Summarize @docs/guides/deploy.md ', [folder, file])).toEqual([file]);
    expect(mentionsInText('Summarize @docs/guides/dep', [folder])).toEqual([]);
    expect(mentionsInText('What is in @docs/guides/? And (@docs/guides/deploy.md).', [folder, file])).toEqual([folder, file]);
    // A section whose heading starts another chosen one's: only where the longer one is not.
    expect(mentionsInText('Summarize #Install on Windows ', [install, windows])).toEqual([windows]);
    expect(mentionsInText('Compare #Install and #Install on Windows', [install, windows])).toEqual([install, windows]);
    // Not chosen, the longer text is just words after the mention.
    expect(mentionsInText('Run #Install on the build server', [install])).toEqual([install]);
    // Inside a word or an e-mail address it is no mention.
    expect(mentionsInText('mail me@docs/guides/ now', [folder])).toEqual([]);
    // Regression: an apostrophe, a quote or CJK punctuation right after a chosen mention dropped it from the message.
    expect(mentionsInText("Explain @docs/guides/deploy.md's steps", [file])).toEqual([file]);
    expect(mentionsInText('总结 @docs/guides/deploy.md。', [file])).toEqual([file]);
    expect(mentionsInText('Read (@docs/guides/deploy.md"), please', [file])).toEqual([file]);
    expect(mentionsInText('Summarize @docs/guides/deploy.md-old', [file])).toEqual([]);
    // Regression: a quote before a chosen mention, or CJK text right after it (no space, as Chinese and Japanese are
    // written), dropped it from the message.
    expect(mentionsInText('Explain "@docs/guides/deploy.md" ', [file])).toEqual([file]);
    expect(mentionsInText('Explain “#Install” and ‘@docs/guides/deploy.md’', [install, file])).toEqual([install, file]);
    expect(mentionsInText('请总结 @docs/guides/deploy.md的步骤', [file])).toEqual([file]);
    expect(mentionsInText('「#Install」の手順を説明して', [install])).toEqual([install]);
    expect(mentionsInText('#Install의 단계를 요약해 줘', [install])).toEqual([install]);
    // After a folder, a CJK letter goes on with a path inside it.
    expect(mentionsInText('总结 @docs/guides/部署.md', [folder])).toEqual([]);
  });

  it('keeps a chosen mention in the message box until it is empty; only whole mentions go with the message', () => {
    const folder = { token: '@docs/guides/', kind: 'folder', path: 'docs/guides' } as const;
    const file = { token: '@docs/guides/deploy.md', kind: 'file', path: 'docs/guides/deploy.md' } as const;
    const pipeline = { token: '#Pipeline', kind: 'section', path: 'docs/guides/deploy.md', heading: 'Pipeline', line: 9 } as const;
    const store = useAiUiStore.getState;
    useAiUiStore.setState({ draft: '', mentions: [] });
    store().addMention(folder);
    store().setDraft('Summarize @docs/guides/ ');
    store().setDraft('Summarize @docs/guides/');
    expect(store().mentions).toEqual([folder]);
    store().addMention(file);
    store().setDraft('Summarize @docs/guides/deploy.md ');
    // The folder's token is the start of the file's: it stays chosen, but only the file goes with the message.
    expect(store().mentions).toEqual([folder, file]);
    expect(mentionsInText(store().draft, store().mentions)).toEqual([file]);
    // Out of the text, they go with no message, and come back with their tokens (cut and paste, Backspace and Undo).
    store().setDraft('Summarize ');
    expect(mentionsInText(store().draft, store().mentions)).toEqual([]);
    store().setDraft('Summarize @docs/guides/deploy.md ');
    expect(mentionsInText(store().draft, store().mentions)).toEqual([file]);
    store().setDraft('');
    expect(store().mentions).toEqual([]);
    // Regression: a word typed in front of a mention at the start made it no whole mention for one keystroke
    // ("E#Pipeline"), and the store forgot it for good.
    store().addMention(pipeline);
    for (const draft of ['#Pipeline what runs here?', 'E#Pipeline what runs here?', 'Ex#Pipeline what runs here?', 'Ex #Pipeline what runs here?'])
      store().setDraft(draft);
    expect(store().mentions).toEqual([pipeline]);
    expect(mentionsInText(store().draft, store().mentions)).toEqual([pipeline]);
    store().setDraft('');
    expect(store().mentions).toEqual([]);
    useAiUiStore.setState({ draft: '', mentions: [] });
  });

  it('knows when @ or # is being typed at the caret', () => {
    expect(mentionAt('Look at @dep', 12)).toEqual({ trigger: '@', query: 'dep', start: 8 });
    expect(mentionAt('#', 1)).toEqual({ trigger: '#', query: '', start: 0 });
    expect(mentionAt('see (#pip', 9)).toEqual({ trigger: '#', query: 'pip', start: 5 });
    // A space ends it; an e-mail address or a word with # inside is not one.
    expect(mentionAt('Look at @dep now', 16)).toBeNull();
    expect(mentionAt('me@example', 10)).toBeNull();
    expect(mentionAt('C#', 2)).toBeNull();
    // Only up to the caret.
    expect(mentionAt('@deploy.md', 4)).toEqual({ trigger: '@', query: 'dep', start: 0 });
  });

  it('labels a range like code editors do and previews text on one line', () => {
    expect(rangeLabel('docs/guides/deploy.md', 12, 12)).toBe('deploy.md:12');
    expect(rangeLabel('docs/guides/deploy.md', 12, 14)).toBe('deploy.md:12–14');
    expect(previewOf('a\n\n  b\tc')).toBe('a b c');
    expect(previewOf('x'.repeat(400)).length).toBe(280);
  });
});
