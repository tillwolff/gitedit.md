import type { BlockStyle, RepoStyle } from '../types';
import type { EffStyle } from './inline-print';

/** Repo style defaults (FR-EDIT-03): used when neither the block nor the repo configuration says otherwise. */
export const DEFAULT_REPO_STYLE: RepoStyle = Object.freeze({
  bullet: '-',
  emphasis: '_',
  strong: '**',
  headingStyle: 'atx',
  lineWrap: 'preserve',
}) as RepoStyle;

/** The effective style for new syntax in one block: the block's inferred style, else the repo style. */
export interface Style extends EffStyle {
  readonly bullet: '-' | '*' | '+';
  readonly orderedDelimiter: '.' | ')';
  readonly fence: string;
  readonly headingStyle: 'atx' | 'setext';
  readonly rule: string;
  readonly tableAligned: boolean;
  readonly lineWrap: 'preserve' | 'none' | number;
}

export function effectiveStyle(block: BlockStyle, repo: RepoStyle, useBlock = true): Style {
  const b = useBlock ? block : {};
  const fenceChar = b.fence?.char ?? repo.fence ?? '`';
  return {
    emphasis: b.emphasis ?? repo.emphasis,
    strong: b.strong ?? repo.strong,
    hardBreak: b.hardBreak ?? repo.hardBreak ?? 'backslash',
    bullet: b.bullet ?? repo.bullet,
    orderedDelimiter: b.orderedDelimiter ?? repo.orderedDelimiter ?? '.',
    fence: fenceChar.repeat(Math.max(3, b.fence?.length ?? 3)),
    headingStyle: b.heading ?? repo.headingStyle,
    rule: repo.rule ?? '---',
    tableAligned: (b.tablePadding ?? 'aligned') === 'aligned',
    lineWrap: repo.lineWrap,
  };
}
