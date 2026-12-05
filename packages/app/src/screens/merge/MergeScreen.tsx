import { useState } from 'react';
import { isAbortError } from '@gitedit/platform';
import { Button } from '@gitedit/ui';
import { useObservable, useQuery, useServices } from '../../services/context';
import { describeError } from '../../services/errors';
import type { AppServices, MergeSessionView, Resolution, Task } from '../../services/types';
import { navigate, setOverlay, type Route } from '../../router';
import { AppShell } from '../../shell/AppShell';
import { useCommand } from '../../shell/CommandLayer';
import { ConflictView, type MergeView } from './ConflictView';
import { FileConflictView } from './FileConflictView';
import { MergeSidePanel, type MergeFailure } from './MergeSidePanel';
import { initialPage, pickRegion, sessionWords, stepConflict, type ConflictPointer } from './model';
import './merge.css';

/**
 * Merge · resolve conflicts (design-specs/Merge.md; FR-GIT-07, FR-GIT-14, FR-GIT-02, FR-GIT-04, FR-EDIT-15).
 * Left: progress, conflicted and clean pages and assets, the Finish form. Main: one conflict at a time with Mine |
 * Theirs and the Result; an asset (or a page one side deleted) is kept as a whole from one side. Every tick, Done and
 * Reset goes through `merge.resolve` (one undo step each); Ctrl Z / Ctrl Shift Z undo and redo outside text fields. A
 * merge that is not in progress shows a short empty state with the way to start one. A pull that stopped at one of the
 * user's commits (a rebase) is resolved here too; when Finish stops at the next commit, the screen stays on its conflicts.
 */
export function MergeScreen({ path }: { readonly path?: string }) {
  const services = useServices();
  const session = useObservable(services.merge.session);
  if (!session) return <NoMerge />;
  return <ActiveMerge session={session} {...(path ? { initialPath: path } : {})} />;
}

function NoMerge() {
  const services = useServices();
  const op = useObservable(services.git.state)?.operation ?? null;
  // A cherry-pick, revert or bisect another tool started is resolved there (FR-GIT-14: detected and shown).
  if (op && op.kind !== 'merge' && op.kind !== 'rebase')
    return (
      <AppShell>
        <div className="ge-mg-empty" data-testid="screen-merge">
          <h2>Another tool is in the middle of a {op.kind === 'am' ? 'patch series' : op.kind}</h2>
          <p>Finish or cancel it there. Until then GitEdit.md switches no branches and pulls nothing.</p>
        </div>
      </AppShell>
    );
  return (
    <AppShell>
      <div className="ge-mg-empty" data-testid="screen-merge">
        <h2>No merge in progress</h2>
        <p>Start one from the branch menu in the status bar.</p>
        <Button size={36} variant="primary" icon="git-merge" onPress={() => setOverlay('merge-start')}>
          Merge branches…
        </Button>
      </div>
    </AppShell>
  );
}

function hookOutput(err: unknown, task: Task<unknown>): string | null {
  const details = (err as { details?: Record<string, unknown> } | null)?.details;
  const fromDetails = details && (typeof details['output'] === 'string' ? details['output'] : typeof details['stderr'] === 'string' ? details['stderr'] : null);
  if (fromDetails) return fromDetails;
  const log = task.progress.get().log;
  return log && log.length > 0 ? log.join('\n') : null;
}

function exitRoute(services: AppServices, path: string | null): Route {
  if (path) return { screen: 'page', path };
  const root = services.repositories.current.get()?.docsRoot ?? '';
  return { screen: 'folder', path: root };
}

function ActiveMerge({ session, initialPath }: { readonly session: MergeSessionView; readonly initialPath?: string }) {
  const services = useServices();
  const os = services.app.info.os;
  const [pointer, setPointer] = useState<ConflictPointer | null>(() => {
    const p = initialPage(session, initialPath);
    return p ? { path: p, regionId: null, land: 'auto' } : null;
  });
  const [view, setView] = useState<MergeView>('rendered');
  const [editing, setEditing] = useState<{ readonly regionId: string; readonly draft: string } | null>(null);
  const [revision, setRevision] = useState(0);
  const [message, setMessage] = useState(session.message);
  const [busy, setBusy] = useState<{ readonly action: 'finish' | 'cancel'; readonly task: Task<unknown> } | null>(null);
  const [failure, setFailure] = useState<MergeFailure | null>(null);

  const isListed = (path: string) => session.conflictedPages.some((p) => p.path === path) || session.binaryConflicts.some((f) => f.path === path);
  const selectedPath = pointer && isListed(pointer.path) ? pointer.path : initialPage(session);
  const file = session.binaryConflicts.find((f) => f.path === selectedPath) ?? null;
  const pagePath = file ? null : selectedPath;
  const query = useQuery(
    () => (pagePath ? services.merge.conflictedPage(pagePath) : Promise.resolve(null)),
    [pagePath, revision, session.conflictsResolved, session.conflictsTotal, session.canUndo, session.canRedo],
  );
  const page = query.status === 'ready' && query.value && query.value.path === pagePath ? query.value : null;
  const region = page ? pickRegion(page, pointer ?? { regionId: null, land: 'auto' }) : null;

  // Pin the shown conflict before anything changes it, so resolving it does not jump to the next open one.
  const pin = () => {
    if (page && region) setPointer({ path: page.path, regionId: region.id, land: 'auto' });
  };
  const bump = () => setRevision((r) => r + 1);
  const fail = (action: MergeFailure['action'], err: unknown, task: Task<unknown> | null) =>
    setFailure({ action, guide: describeError(err), output: task ? hookOutput(err, task) : null });
  const resolve = (r: Resolution | null) => {
    if (!page || !region) return;
    pin();
    setEditing(null);
    services.merge.resolve(page.path, region.id, r).then(bump, (err: unknown) => fail('resolve', err, null));
  };
  const undo = () => {
    pin();
    setEditing(null);
    services.merge.undo().then(bump, (err: unknown) => fail('resolve', err, null));
  };
  const redo = () => {
    pin();
    setEditing(null);
    services.merge.redo().then(bump, (err: unknown) => fail('resolve', err, null));
  };
  useCommand({ id: 'merge.undo', title: 'Undo merge choice', keys: ['Mod+Z'], inEditable: false, enabled: () => session.canUndo && busy === null, run: undo });
  useCommand({
    id: 'merge.redo',
    title: 'Redo merge choice',
    keys: ['Mod+Shift+Z'],
    inEditable: false,
    enabled: () => session.canRedo && busy === null,
    run: redo,
  });

  const step = (delta: -1 | 1) => {
    if (!page || !region) return;
    const next = stepConflict(session.conflictedPages, page, region.id, delta);
    if (next) {
      setEditing(null);
      setPointer(next);
    }
  };

  const resolveFile = (side: 'mine' | 'theirs' | null) => {
    if (!file) return;
    services.merge.resolve(file.path, 'file', side ? { kind: side } : null).then(bump, (err: unknown) => fail('resolve', err, null));
  };

  const leaveTo = () => exitRoute(services, pagePath ?? (file?.kind === 'page' ? file.path : null));
  const finish = async () => {
    setFailure(null);
    await services.merge.setMessage(message).catch(() => {});
    const task = services.merge.finish();
    setBusy({ action: 'finish', task });
    task.result.then(
      () => {
        setBusy(null);
        // A pull (rebase) that stopped again at the next commit: its conflicts are the session now.
        if (services.merge.session.get()) {
          setEditing(null);
          setPointer(null);
          return;
        }
        navigate(leaveTo());
      },
      (err: unknown) => {
        setBusy(null);
        if (!isAbortError(err)) fail('finish', err, task);
      },
    );
  };
  const cancel = () => {
    setFailure(null);
    const task = services.merge.abort();
    setBusy({ action: 'cancel', task });
    task.result.then(
      () => {
        setBusy(null);
        navigate(leaveTo());
      },
      (err: unknown) => {
        setBusy(null);
        if (!isAbortError(err)) fail('cancel', err, task);
      },
    );
  };

  const side = (
    <MergeSidePanel
      session={session}
      selectedPath={selectedPath}
      onSelect={(path) => {
        setEditing(null);
        setPointer({ path, regionId: null, land: 'auto' });
      }}
      onOpenClean={(path) => navigate({ screen: 'page', path })}
      onBack={() => navigate(leaveTo())}
      message={message}
      onMessage={(m) => {
        setMessage(m);
        void services.merge.setMessage(m).catch(() => {});
      }}
      busy={busy}
      failure={failure}
      onFinish={() => void finish()}
      onCancel={cancel}
      onCopyFailure={(f) => void services.system.copyText([f.guide.title, f.guide.message, f.output ?? ''].filter(Boolean).join('\n\n')).catch(() => {})}
      onDismissFailure={() => setFailure(null)}
    />
  );

  let main;
  if (file) {
    main = (
      <FileConflictView
        file={file}
        into={session.into}
        from={session.from}
        onResolve={resolveFile}
        canUndo={session.canUndo && busy === null}
        canRedo={session.canRedo && busy === null}
        onUndo={undo}
        onRedo={redo}
        os={os}
      />
    );
  } else if (!pagePath) {
    main = (
      <div className="ge-mg-empty">
        <h2>Every page merged on its own</h2>
        <p>
          {session.kind === 'rebase'
            ? `Nothing needs your decision. Finish the ${sessionWords(session).noun} to put your commit on top of ${session.from}.`
            : 'Nothing needs your decision. Finish the merge to create the merge commit.'}
        </p>
      </div>
    );
  } else if (query.status === 'error' && !page) {
    const g = describeError(query.error);
    main = (
      <div className="ge-mg-empty" role="alert">
        <h2>{g.title}</h2>
        <p>{g.message}</p>
        <Button size={32} onPress={query.refresh}>
          Try again
        </Button>
      </div>
    );
  } else if (page && region) {
    const pages = session.conflictedPages;
    main = (
      <ConflictView
        page={page}
        region={region}
        view={view}
        onView={setView}
        canPrev={stepConflict(pages, page, region.id, -1) !== null}
        canNext={stepConflict(pages, page, region.id, 1) !== null}
        onStep={step}
        onResolve={resolve}
        canUndo={session.canUndo && busy === null}
        canRedo={session.canRedo && busy === null}
        onUndo={undo}
        onRedo={redo}
        editing={editing?.regionId === region.id ? { draft: editing.draft } : null}
        onEditing={(e) => {
          pin();
          setEditing(e ? { regionId: region.id, draft: e.draft } : null);
        }}
        os={os}
      />
    );
  } else main = null;

  return (
    <AppShell side={side}>
      <div className="ge-mg-screen" data-testid="screen-merge">
        {main}
      </div>
    </AppShell>
  );
}
