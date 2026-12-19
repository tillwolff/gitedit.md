import { describe, expect, it } from 'vitest';
import { assistedByName, commitAiNames, withAssistedBy } from '../src/screens/changes/model';
import type { ChangeMarksSummary, ChangesView } from '../src/services/types';

/** The `Assisted-by:` trailers of a commit that holds AI changes (FR-AI-45, D-59). */
describe('withAssistedBy', () => {
  it('starts a trailer block after a blank line, never in the subject', () => {
    expect(withAssistedBy('docs: fix typo', ['GitEdit.md'])).toBe('docs: fix typo\n\nAssisted-by: GitEdit.md');
    expect(withAssistedBy('Update the guide\n\nExplains the deploy steps.\n', ['Claude Code'])).toBe(
      'Update the guide\n\nExplains the deploy steps.\n\nAssisted-by: Claude Code',
    );
    // A body whose last paragraph is prose with a colon in it is not a trailer block.
    expect(withAssistedBy('Subject\n\nNote: this changes\nthe order', ['GitEdit.md'])).toBe(
      'Subject\n\nNote: this changes\nthe order\n\nAssisted-by: GitEdit.md',
    );
  });

  it('joins an existing trailer block and does not repeat a trailer the message has', () => {
    expect(withAssistedBy('Subject\n\nBody\n\nRefs: #12\nCo-authored-by: Ana <ana@example.com>', ['GitEdit.md', 'Cursor'])).toBe(
      'Subject\n\nBody\n\nRefs: #12\nCo-authored-by: Ana <ana@example.com>\nAssisted-by: GitEdit.md\nAssisted-by: Cursor',
    );
    expect(withAssistedBy('Subject\n\nassisted-by: gitedit.md', ['GitEdit.md'])).toBe('Subject\n\nassisted-by: gitedit.md');
  });

  it('reads the trailer block as git does: mixed with Signed-off-by, no space after the colon, continuations, comments', () => {
    // A paragraph with Signed-off-by and at least a quarter trailers is a trailer block for git.
    expect(withAssistedBy('Subject\n\nBody\nSigned-off-by: A <a@x>', ['GitEdit.md'])).toBe('Subject\n\nBody\nSigned-off-by: A <a@x>\nAssisted-by: GitEdit.md');
    expect(withAssistedBy('Subject\n\nRefs:#12', ['GitEdit.md'])).toBe('Subject\n\nRefs:#12\nAssisted-by: GitEdit.md');
    expect(withAssistedBy('Subject\n\nFixes: #1\n  continued line', ['GitEdit.md'])).toBe('Subject\n\nFixes: #1\n  continued line\nAssisted-by: GitEdit.md');
    // Comment lines at the end stay last (git drops them); the trailer goes above them, as git interpret-trailers puts it.
    expect(withAssistedBy('Subject\n\nRefs: 1\n# a comment', ['GitEdit.md'])).toBe('Subject\n\nRefs: 1\nAssisted-by: GitEdit.md\n# a comment');
    expect(withAssistedBy('Subject\n\n# Please enter the message', ['GitEdit.md'])).toBe('Subject\n\nAssisted-by: GitEdit.md\n\n# Please enter the message');
    // Continuation lines count as neither trailer nor text, and a comment ends a continuation (as git counts them).
    expect(withAssistedBy('Subject\n\np\np\np\np\nSigned-off-by: A\n  c\n  c', ['X'])).toBe(
      'Subject\n\np\np\np\np\nSigned-off-by: A\n  c\n  c\n\nAssisted-by: X',
    );
    expect(withAssistedBy('Subject\n\nRefs: 1\n# c\n  cont', ['X'])).toBe('Subject\n\nRefs: 1\n# c\n  cont\n\nAssisted-by: X');
    // Without Signed-off-by, a paragraph with prose in it is no trailer block.
    expect(withAssistedBy('Subject\n\nBody\nRefs: #1', ['GitEdit.md'])).toBe('Subject\n\nBody\nRefs: #1\n\nAssisted-by: GitEdit.md');
    // The same trailer written another way is not added again.
    expect(withAssistedBy('Subject\n\nAssisted-by:  gitedit.md ', ['GitEdit.md'])).toBe('Subject\n\nAssisted-by:  gitedit.md ');
  });

  it('leaves the message alone without names or without text', () => {
    expect(withAssistedBy('Subject', [])).toBe('Subject');
    expect(withAssistedBy('  \n', ['GitEdit.md'])).toBe('  \n');
    // Regression: a subject starting with # (kept by git's whitespace clean-up) still gets its trailer.
    expect(withAssistedBy('#123 Fix login', ['GitEdit.md'])).toBe('#123 Fix login\n\nAssisted-by: GitEdit.md');
    expect(withAssistedBy('Subject', ['Zed', 'zed'])).toBe('Subject\n\nAssisted-by: Zed');
  });
});

describe('commitAiNames', () => {
  const entry = (path: string) => ({ path, status: 'M', isAsset: false });
  const changes = (staged: readonly string[], unstaged: readonly string[]): ChangesView =>
    ({ groups: { staged: staged.map(entry), unstaged: unstaged.map(entry), conflicted: [] } }) as unknown as ChangesView;
  const marks: ChangeMarksSummary = new Map([
    ['docs/a.md', { ai: 'Chat', ais: ['Chat'], external: false }],
    ['docs/b.md', { ai: 'Zed', ais: ['Zed'], external: false }],
    ['docs/c.md', { ai: 'Claude Code', ais: ['Chat', 'Claude Code'], external: true }],
    ['docs/d.md', { ai: null, ais: [], external: true }],
  ]);

  it('names the AIs of the files the commit takes: the staged ones, or with nothing staged every changed one', () => {
    expect(commitAiNames(changes(['docs/b.md', 'docs/d.md'], ['docs/a.md']), null, marks)).toEqual(['Zed']);
    // Every AI with a mark in a file, not only the last one.
    expect(commitAiNames(changes(['docs/c.md'], []), null, marks)).toEqual(['GitEdit.md', 'Claude Code']);
    expect(commitAiNames(changes([], ['docs/c.md', 'docs/b.md', 'docs/a.md', 'docs/d.md']), null, marks)).toEqual(['GitEdit.md', 'Claude Code', 'Zed']);
  });

  it('names nothing for changes made outside GitEdit.md or without marks', () => {
    expect(commitAiNames(changes(['docs/d.md', 'docs/e.md'], []), null, marks)).toEqual([]);
    expect(commitAiNames(null, null, marks)).toEqual([]);
  });

  it('keeps an MCP client name on one line', () => {
    expect(assistedByName('Chat')).toBe('GitEdit.md');
    expect(assistedByName('Evil\nSigned-off-by: x')).toBe('Evil Signed-off-by: x');
    expect(assistedByName('\u0007')).toBe('AI');
    expect(assistedByName('Evil\u202eedoC')).toBe('Evil edoC');
    expect(assistedByName('x'.repeat(100))).toBe('x'.repeat(64));
  });
});
