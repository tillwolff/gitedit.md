import { formatShortcut, type OsId } from '@gitedit/platform';
import { Button, IconButton, StatusChip, Swatch } from '@gitedit/ui';
import { describeError } from '../../services/errors';
import type { FileConflictView as FileConflict, FileVersion } from '../../services/types';
import { fileSummary, FileView, Loading } from '../../files/FileView';
import { useFilePreview } from '../../files/useFilePreview';
import { fileSideCopy, fileStatus } from './model';

export interface FileConflictViewProps {
  readonly file: FileConflict;
  /** Branch merged into (mine) and the incoming one (theirs). */
  readonly into: string;
  readonly from: string;
  /** `null` resets the choice. Every call is one undo step. */
  readonly onResolve: (side: 'mine' | 'theirs' | null) => void;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
  readonly os: OsId;
}

/**
 * The main column of the Merge screen for a conflict that has no regions (FR-GIT-07; not on the Merge board): an
 * asset changed on both branches, or a page one side deleted. Both versions side by side, each in the viewer for its
 * kind (PDF, Office files, tables, images, code; D-40), one of them is kept as a whole. The choice goes through
 * `merge.resolve(path, 'file', …)` like every other decision.
 */
export function FileConflictView(props: FileConflictViewProps) {
  const { file } = props;
  const status = fileStatus(file.resolution, props.into, props.from);
  return (
    <div className="ge-mg-main" data-testid="merge-file-conflict">
      <header className="ge-mg-head ge-titlebar ge-titlebar--end ge-titlebar--divider">
        <div className="ge-mg-head__title">
          <span className="ge-mg-head__name">{file.title}</span>
          <span className="ge-mg-head__path">{file.displayPath}</span>
          <StatusChip tone={file.resolution ? 'success' : 'danger'}>{file.resolution ? 'Conflict resolved' : '1 conflict left'}</StatusChip>
        </div>
      </header>
      <div className="ge-mg-body">
        <section aria-label="Result" className="ge-mg-result ge-mg-result--file">
          <div className="ge-mg-result__bar">
            <span className="ge-mg-result__title">Result</span>
            <span className={`ge-mg-result__status is-${status.tone}`} aria-live="polite">
              {status.text}
            </span>
            <span className="ge-grow" />
            <span>{file.kind === 'asset' ? 'Files like this merge as a whole: keep one version.' : 'One side deleted this page: keep one version.'}</span>
            {file.resolution ? (
              <Button variant="ghost" size={28} icon="undo" hint="Press to choose again" onPress={() => props.onResolve(null)}>
                Reset
              </Button>
            ) : null}
            <span className="ge-mg-divider" aria-hidden="true" />
            <IconButton
              size={28}
              appearance="bordered"
              icon="undo"
              iconSize={14}
              label="Undo"
              hint={`Press to undo your last choice or edit (${formatShortcut(props.os, ['Mod', 'Z'])})`}
              isDisabled={!props.canUndo}
              onPress={props.onUndo}
            />
            <IconButton
              size={28}
              appearance="bordered"
              icon="redo"
              iconSize={14}
              label="Redo"
              hint={`Press to redo what you undid (${formatShortcut(props.os, ['Mod', 'Shift', 'Z'])})`}
              isDisabled={!props.canRedo}
              onPress={props.onRedo}
            />
          </div>
        </section>
        <div className="ge-mg-panes ge-mg-panes--file">
          {(['mine', 'theirs'] as const).map((side) => {
            const version = file[side];
            const branch = side === 'mine' ? props.into : props.from;
            const copy = fileSideCopy(side, version !== null, branch);
            const picked = file.resolution === side;
            const faded = file.resolution !== null && !picked;
            return (
              <section
                key={side}
                aria-label={`${side === 'mine' ? 'Mine' : 'Theirs'} · ${branch}`}
                className={`ge-mg-pane ge-mg-pane--${side}${picked ? ' is-picked' : ''}${faded ? ' is-faded' : ''}`}
              >
                <div className="ge-mg-pane__bar">
                  <Swatch side={side} />
                  <span className="ge-mg-pane__label">{side === 'mine' ? 'Mine' : 'Theirs'}</span>
                  <span className="ge-mg-pane__branch">{branch}</span>
                  <span className="ge-grow" />
                  <span>{side === 'mine' ? "The branch you're on" : 'Incoming'}</span>
                </div>
                <div className="ge-mg-file">
                  {!version ? (
                    <div className="ge-mg-file__preview">
                      <span className="ge-mg-file__none">Deleted on {branch}</span>
                    </div>
                  ) : (
                    <SidePreview version={version.version} label={`${file.title} on ${branch}`} />
                  )}
                  <Button
                    variant={picked ? 'primary' : 'secondary'}
                    size={32}
                    icon={picked ? 'check' : undefined}
                    hint={copy.hint}
                    aria-pressed={picked}
                    onPress={() => props.onResolve(side)}
                  >
                    {copy.action}
                  </Button>
                </div>
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** One side's version in the viewer for its kind, with its summary (`Excel workbook · 2 sheets · 14 KB`). */
function SidePreview({ version, label }: { readonly version: FileVersion; readonly label: string }) {
  const q = useFilePreview(version);
  return (
    <div className="ge-mg-file__preview ge-mg-file__preview--view" data-testid="merge-file-preview">
      {q.status === 'loading' ? (
        <Loading label="Loading this version" />
      ) : q.status === 'error' ? (
        <span className="ge-mg-file__none" role="alert">
          {describeError(q.error).message}
        </span>
      ) : (
        <>
          <span className="ge-mg-file__summary">{fileSummary(q.value)}</span>
          <FileView view={q.value} variant="pane" label={label} />
        </>
      )}
    </div>
  );
}
