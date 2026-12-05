import { Icon, StatusLetter } from '@gitedit/ui';
import type { EditWarning, PlannedFileChange } from '@gitedit/workspace';
import type { EditPlanView } from '../../services/types';
import { plural } from '../../services/format';
import { docsRelative } from '../../tree/model';

/**
 * The WorkspaceEdit preview body (IMPLEMENTATION 4 "a preview lists the files and links that will change"): a summary
 * line, one row per file (letter as the git status the change will produce: A create, M edit, D delete, R move), the
 * number of links rewritten per file, and the plan's warnings in the warning colour.
 */
export function PlanSummary({ plan }: { readonly plan: EditPlanView }) {
  const s = plan.summary;
  const parts = [plural(s.files, 'file')];
  if (s.linksRewritten > 0) parts.push(`${plural(s.linksRewritten, 'link')} updated`);
  if (s.assetsMoved > 0) parts.push(`${plural(s.assetsMoved, 'asset')} moved`);
  return <p className="ge-structure__summary">{parts.join(' · ')}</p>;
}

const LETTER: Record<PlannedFileChange['change'], 'A' | 'M' | 'D' | 'R' | null> = { create: 'A', edit: 'M', delete: 'D', move: 'R', mkdir: null };
const CHANGE_LABEL: Record<PlannedFileChange['change'], string> = {
  create: 'Created',
  edit: 'Edited',
  delete: 'Deleted',
  move: 'Moved',
  mkdir: 'New folder',
};

export function FileChangeList({ files, docsRoot }: { readonly files: readonly PlannedFileChange[]; readonly docsRoot: string }) {
  if (files.length === 0) return null;
  return (
    <ul className="ge-structure__files" aria-label="Files that will change">
      {files.map((f) => {
        const letter = LETTER[f.change];
        return (
          <li key={`${f.change}:${f.from ?? ''}:${f.path}`} className="ge-structure__file">
            <span className="ge-structure__file-mark" title={CHANGE_LABEL[f.change]}>
              {letter ? <StatusLetter status={letter} /> : <Icon name="folder" size={14} />}
            </span>
            <span className="ge-structure__file-path">
              {f.from ? (
                <>
                  <span className="ge-structure__file-from">{docsRelative(f.from, docsRoot)}</span>
                  <Icon name="arrow-right" size={12} strokeWidth={2} />
                </>
              ) : null}
              <span>{docsRelative(f.path, docsRoot)}</span>
            </span>
            {f.linksRewritten ? <span className="ge-structure__file-meta">{plural(f.linksRewritten, 'link')}</span> : null}
            {f.isAsset ? <span className="ge-structure__file-meta">asset</span> : null}
          </li>
        );
      })}
    </ul>
  );
}

export function PlanWarnings({ warnings }: { readonly warnings: readonly EditWarning[] }) {
  if (warnings.length === 0) return null;
  return (
    <ul className="ge-structure__warnings" aria-label="Warnings">
      {warnings.map((w) => (
        <li key={`${w.code}:${w.message}`}>
          <Icon name="alert-triangle" size={14} strokeWidth={2.1} />
          <span>{w.message}</span>
        </li>
      ))}
    </ul>
  );
}
