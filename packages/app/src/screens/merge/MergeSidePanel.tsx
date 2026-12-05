import { useState } from 'react';
import type { TaskProgress } from '@gitedit/platform';
import { Button, DiffStat, FileRow, Icon, ProgressBar, Tooltip } from '@gitedit/ui';
import { useObservable } from '../../services/context';
import type { ErrorGuide } from '../../services/errors';
import type { MergeSessionView, Task } from '../../services/types';
import { cancelBullets, finishHint, rebaseNote, sessionWords } from './model';

export interface MergeFailure {
  /** What failed: Finish and Cancel offer 'Try again'; a failed tick or undo only reports. */
  readonly action: 'finish' | 'cancel' | 'resolve';
  readonly guide: ErrorGuide;
  /** Hook or git output to show and copy (FR-GIT-15). */
  readonly output: string | null;
}

export interface MergeSidePanelProps {
  readonly session: MergeSessionView;
  readonly selectedPath: string | null;
  readonly onSelect: (path: string) => void;
  readonly onOpenClean: (path: string) => void;
  readonly onBack: () => void;
  readonly message: string;
  readonly onMessage: (m: string) => void;
  readonly busy: { readonly action: 'finish' | 'cancel'; readonly task: Task<unknown> } | null;
  readonly failure: MergeFailure | null;
  readonly onFinish: () => void;
  readonly onCancel: () => void;
  readonly onCopyFailure: (f: MergeFailure) => void;
  readonly onDismissFailure: () => void;
}

/**
 * Left panel of the Merge screen (Merge.md §2.1): back link, "Merge in progress" with direction and progress, the
 * conflicted pages and assets ("Needs your decision", per-page counts and Done) and the clean pages and assets
 * ("Merged cleanly"; assets also while the page tree hides them), and the Finish form (commit message, hint, Cancel
 * with the rich tooltip, Finish merge). Failures of Finish/Cancel (hook, lock, anything else) show above the buttons
 * with the guided actions (FR-GIT-12, FR-GIT-15). A pull that stopped at one of the user's commits (a rebase; not on
 * the board) reads "Pull in progress" / "Finish pull" and says where the commits go instead of the message field.
 */
export function MergeSidePanel(p: MergeSidePanelProps) {
  const { session } = p;
  const left = session.conflictsTotal - session.conflictsResolved;
  const hint = finishHint(left, session);
  const working = p.busy !== null;
  // A pull (rebase) stopped at one of the user's commits: no merge commit, each commit keeps its message (FR-GIT-14).
  const { noun } = sessionWords(session);
  const Noun = noun.charAt(0).toUpperCase() + noun.slice(1);
  return (
    <section aria-label={Noun} className="ge-mg-side">
      <div className="ge-mg-side__back">
        <Button variant="ghost" size={32} icon="arrow-left" iconSize={16} hint={`Press to go back to the pages. The ${noun} stays open.`} onPress={p.onBack}>
          Pages
        </Button>
      </div>
      <div className="ge-mg-side__head">
        <h2>{Noun} in progress</h2>
        <div className="ge-mg-side__dir">
          <span>{session.from}</span>
          <Icon name="arrow-right" size={13} strokeWidth={2} />
          <span>{session.into}</span>
        </div>
        {session.startedElsewhere ? <div className="ge-mg-side__note">Started outside GitEdit.md</div> : null}
        <div className="ge-mg-side__caption">
          <span>
            {session.conflictsResolved} of {session.conflictsTotal} conflict{session.conflictsTotal === 1 ? '' : 's'} resolved
          </span>
        </div>
        <ProgressBar
          label="Conflicts resolved"
          value={session.conflictsResolved}
          maxValue={Math.max(1, session.conflictsTotal)}
          valueLabel={`${session.conflictsResolved} of ${session.conflictsTotal}`}
          style={{ marginTop: 8 }}
        />
      </div>
      <div className="ge-mg-side__lists">
        {session.conflictedPages.length + session.binaryConflicts.length > 0 ? (
          <>
            <h3 className="ge-mg-side__group">Needs your decision · {session.conflictedPages.length + session.binaryConflicts.length}</h3>
            {session.conflictedPages.map((c) => {
              const done = c.resolved >= c.total;
              return (
                <FileRow
                  key={c.path}
                  title={c.title}
                  path={c.displayPath}
                  mark={{ kind: 'conflict', resolved: done }}
                  selected={c.path === p.selectedPath}
                  trailing={<span className={done ? 'ge-mg-success' : 'ge-mg-danger'}>{done ? 'Done' : `${c.total - c.resolved} left`}</span>}
                  onPress={() => p.onSelect(c.path)}
                />
              );
            })}
            {/* Not on the board: assets (and pages one side deleted) are kept as a whole from one side. */}
            {session.binaryConflicts.map((c) => (
              <FileRow
                key={c.path}
                title={c.title}
                path={c.displayPath}
                mark={{ kind: 'conflict', resolved: c.resolution !== null }}
                selected={c.path === p.selectedPath}
                trailing={<span className={c.resolution ? 'ge-mg-success' : 'ge-mg-danger'}>{c.resolution ? 'Done' : 'Choose a version'}</span>}
                onPress={() => p.onSelect(c.path)}
              />
            ))}
          </>
        ) : null}
        <h3 className="ge-mg-side__group ge-mg-side__group--next">Merged cleanly · {session.cleanPages.length}</h3>
        {session.cleanPages.map((c) => {
          // An asset opens the page it belongs to; one outside any page (or a deleted page) is listed only.
          const open = c.status === 'D' ? null : c.kind === 'page' ? c.path : c.pagePath;
          return (
            <FileRow
              key={c.path}
              title={c.title}
              path={c.displayPath}
              mark={{ kind: 'status', status: c.status }}
              trailing={<DiffStat {...(c.additions > 0 ? { added: c.additions } : {})} {...(c.deletions > 0 ? { removed: c.deletions } : {})} />}
              {...(open
                ? {
                    hint: c.kind === 'page' ? 'Press to open this page. The merge stays open.' : 'Press to open the page with this file. The merge stays open.',
                    onPress: () => p.onOpenClean(open),
                  }
                : { isDisabled: true })}
            />
          );
        })}
      </div>
      <form
        aria-label={`Finish ${noun}`}
        className="ge-mg-finish"
        onSubmit={(e) => {
          e.preventDefault();
          if (hint.ready && !working) p.onFinish();
        }}
      >
        {session.kind === 'rebase' ? (
          <p className="ge-mg-side__note" data-testid="merge-rebase-note">
            {rebaseNote(session)}
          </p>
        ) : (
          <label className="ge-mg-finish__field">
            <span>Merge commit message</span>
            <textarea rows={2} value={p.message} onChange={(e) => p.onMessage(e.target.value)} disabled={working} />
          </label>
        )}
        {p.failure ? (
          <FailureBox
            failure={p.failure}
            onCopy={() => p.onCopyFailure(p.failure!)}
            onDismiss={p.onDismissFailure}
            onRetry={p.failure.action === 'finish' ? p.onFinish : p.failure.action === 'cancel' ? p.onCancel : null}
          />
        ) : null}
        <div className={`ge-mg-finish__hint${hint.ready ? ' is-ready' : ''}`} aria-live="polite">
          {p.busy ? <BusyLine task={p.busy.task} action={p.busy.action} /> : hint.text}
        </div>
        <div className="ge-mg-finish__buttons">
          <Tooltip title={`Press to cancel the ${noun}`} items={cancelBullets(session)} placement="top start">
            <Button size={36} isDisabled={working} onPress={p.onCancel}>
              Cancel
            </Button>
          </Tooltip>
          <Button size={36} variant="primary" grow type="submit" isDisabled={!hint.ready || working}>
            {p.busy?.action === 'finish' ? 'Finishing…' : `Finish ${noun}`}
          </Button>
        </div>
      </form>
    </section>
  );
}

/** "Running the pre-commit hook…" for task phases `hook:<name>`, the phase message otherwise. */
export function phaseLabel(progress: TaskProgress, action: 'finish' | 'cancel'): string {
  const phase = progress.phase ?? '';
  if (phase.startsWith('hook:')) return `Running the ${phase.slice(5)} hook…`;
  const msg = progress.message ?? phase;
  if (msg) return `${msg}…`;
  return action === 'finish' ? 'Finishing the merge…' : 'Cancelling the merge…';
}

function BusyLine({ task, action }: { readonly task: Task<unknown>; readonly action: 'finish' | 'cancel' }) {
  const progress = useObservable(task.progress);
  return <span className="ge-mg-muted">{phaseLabel(progress, action)}</span>;
}

function FailureBox({
  failure,
  onCopy,
  onRetry,
  onDismiss,
}: {
  readonly failure: MergeFailure;
  readonly onCopy: () => void;
  readonly onRetry: (() => void) | null;
  readonly onDismiss: () => void;
}) {
  const [open, setOpen] = useState(true);
  const { guide } = failure;
  const retry = onRetry !== null && (guide.actions.some((a) => a.id === 'retry') || guide.code === 'LOCKED' || guide.code === 'HOOK_FAILED');
  return (
    <div role="alert" className={`ge-mg-alert ge-mg-alert--${guide.severity === 'warning' ? 'warning' : 'danger'}`}>
      <div className="ge-mg-alert__head">
        <Icon name={guide.severity === 'warning' ? 'alert-circle' : 'alert-triangle'} size={14} strokeWidth={2} />
        <strong className="ge-grow">{guide.title}</strong>
      </div>
      <p className="ge-mg-alert__message">{guide.message}</p>
      {failure.output ? (
        <>
          <button type="button" className="ge-mg-alert__toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? 'Hide output' : 'Show output'}
          </button>
          {open ? <pre className="ge-mg-alert__output">{failure.output}</pre> : null}
        </>
      ) : null}
      <div className="ge-mg-alert__actions">
        {retry ? (
          <Button size={24} variant="quiet" onPress={() => onRetry?.()}>
            Try again
          </Button>
        ) : null}
        {failure.output || guide.actions.some((a) => a.id === 'copy-details') ? (
          <Button size={24} variant="quiet" onPress={onCopy}>
            Copy details
          </Button>
        ) : null}
        <Button size={24} variant="quiet" onPress={onDismiss}>
          Dismiss
        </Button>
      </div>
    </div>
  );
}
