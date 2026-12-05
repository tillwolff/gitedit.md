import { SaveIndicator } from '../shell/StatusBar';
import { ChecksEntryView, type ChecksEntryViewProps } from './ChecksEntry';
import '../shell/shell.css';

const BASE: ChecksEntryViewProps = {
  mode: 'none',
  count: 9,
  severity: 'error',
  stale: false,
  progress: { done: 120, total: 486 },
  panelOpen: false,
  page: { path: 'docs/guides/deploy.md', title: 'Deploy to production' },
  pageCount: 486,
  rerunHint: 'Press to check all pages again',
  announcement: '',
  onRun: () => {},
  onCancel: () => {},
  onRerun: () => {},
  onTogglePanel: () => {},
};

/** The ProblemsFooter board's states, in its order (the open "Run checks" menu is live in the first one). */
const STATES: readonly { readonly title: string; readonly props: Partial<ChecksEntryViewProps> }[] = [
  { title: 'Before the first run (press Run checks for the menu)', props: { mode: 'none' } },
  { title: 'Running · progress and Cancel', props: { mode: 'running' } },
  { title: 'After a run · problems found', props: { mode: 'count' } },
  { title: 'After a run · warnings and info only', props: { mode: 'count', count: 4, severity: 'warning' } },
  { title: 'After a run · info only', props: { mode: 'count', count: 2, severity: 'info' } },
  { title: 'After a run · problems found, panel open', props: { mode: 'count', panelOpen: true } },
  { title: 'After edits · results may be out of date', props: { mode: 'count', stale: true } },
  { title: 'After a run · nothing found', props: { mode: 'clean' } },
];

/**
 * `#/gallery`: the checks entry of the status bar in every ProblemsFooter state (FR-CHECK-04), drawn with
 * {@link ChecksEntryView} and the board's data (no services), so the states can be compared without running checks.
 */
export function ChecksFooterStates() {
  return (
    <section aria-labelledby="gallery-checks-footer-title" className="gx-screens" data-testid="gallery-checks-footer">
      <h2 id="gallery-checks-footer-title" className="gx-h2">
        Checks in the status bar (ProblemsFooter)
      </h2>
      {STATES.map((s) => (
        <div key={s.title} style={{ marginTop: 16 }}>
          <p className="gx-muted">{s.title}</p>
          <div className="ge-sbar" role="group" aria-label={`Status bar: ${s.title}`}>
            <span className="ge-sbar__spacer" />
            <SaveIndicator state="saved" />
            <span className="ge-sbar__divider" aria-hidden="true" />
            <ChecksEntryView {...BASE} {...s.props} />
            <span className="ge-sbar__divider" aria-hidden="true" />
            <span className="ge-sbar__item">LF</span>
            <span className="ge-sbar__item">UTF-8</span>
            <span className="ge-sbar__item">Markdown</span>
          </div>
        </div>
      ))}
    </section>
  );
}
