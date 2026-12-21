import { shortOid } from '@gitedit/text';
import { Button, DiffStat, FileRow, IconButton } from '@gitedit/ui';
import { useObservable, useQuery, useServices } from '../../services/context';
import { shortDate } from '../../services/format';
import type { ChangedFile } from '../../services/types';
import { navigate } from '../../router';
import { AppShell } from '../../shell/AppShell';
import { PageDiffPanel } from '../../diff-views/PageDiffPanel';
import { useCommitChanges } from './commitChanges';
import { graphModel, initials, laneColor, laneOfSha } from './model';
import './graph.css';

/**
 * Git graph · commit diff for one file (Git graph board, "commit diff"; FR-GIT-17, FR-DIFF-04..06, FR-DIFF-11).
 *
 * - Left: "← Git graph", the commit card (author, sha, date, message, parents), "N files changed" with the totals and
 *   the commit's files; the file on screen is selected.
 * - Main: breadcrumb `Git graph / 5b20d4e / <file>`, `File n of N` with previous / next file, then the shared diff
 *   panel (rendered or source, inline or side by side, change navigation) of the file against the commit's first
 *   parent.
 *
 * Route: `#/commit?sha=…&path=…` (no `path`: the first file).
 */
export function CommitScreen({ sha, path }: { readonly sha: string; readonly path?: string }) {
  const services = useServices();
  const settings = useObservable(services.settings.value);
  const session = useCommitChanges(sha);
  const s = session.status === 'ready' ? session.value : null;
  const files: readonly ChangedFile[] = s?.files ?? [];
  const index = Math.max(
    0,
    files.findIndex((f) => f.path === path),
  );
  const file = files[index] ?? null;
  const ws = settings.diff.ignoreWhitespace;
  const diff = useQuery(
    (signal) => (s && file ? services.compare.pageDiff(s.id, file.path, { ignoreWhitespace: ws, signal }) : Promise.resolve(null)),
    [s?.id, file?.path, ws],
  );
  const loaded = diff.status === 'ready' && diff.value && diff.value.path === file?.path ? diff.value : null;
  // Columns read "Before <parent>" and "After <commit>" (the board), not the revision labels of a comparison.
  const parentSha = s?.base.shortSha ?? null;
  const diffValue = loaded
    ? {
        ...loaded,
        left: {
          label: 'Before',
          detail: file?.status === 'A' ? `${parentSha ?? 'empty repository'} · file did not exist` : (parentSha ?? 'empty repository'),
          ...(s?.base.date ? { date: s.base.date } : {}),
        },
        right: { label: 'After', detail: s?.compare.shortSha ?? shortOid(sha), ...(s?.compare.date ? { date: s.compare.date } : {}) },
      }
    : null;
  const open = (p: string) => navigate({ screen: 'commit', sha, path: p }, { replace: true });
  const back = () => navigate({ screen: 'graph', sha });

  // Parents and the lane colour come from the graph when the commit is on its first page.
  const graph = useQuery((signal) => services.git.graph({ signal }), []);
  const view = graph.status === 'ready' ? graph.value : null;
  const model = view ? graphModel(view, view.commits, null) : null;
  const commit = view?.commits.find((c) => c.sha === sha) ?? null;
  const lane = model ? laneOfSha(model, sha) : 0;
  const shortSha = s?.compare.shortSha ?? shortOid(sha);
  const subject = commit?.subject ?? s?.compare.subject ?? '';
  const author = commit?.authorName ?? s?.compare.authorName ?? '';
  const date = commit?.date ?? s?.compare.date ?? null;
  const parents = commit ? commit.parents.map((p) => shortOid(p)) : s?.base.shortSha ? [s.base.shortSha] : [];
  const added = files.reduce((n, f) => n + (f.additions ?? 0), 0);
  const removed = files.reduce((n, f) => n + (f.deletions ?? 0), 0);
  const now = services.app.info.now();

  const side = (
    <section aria-label="Commit" className="ge-dsp ge-commit-side">
      <div className="ge-dsp__back">
        <Button variant="ghost" size={32} icon="arrow-left" iconSize={16} hint="Press to go back to the git graph" onPress={back}>
          Git graph
        </Button>
      </div>
      <div className="ge-commit-card">
        <span className="ge-commit-card__top">
          <span aria-hidden="true" className="ge-graph-avatar ge-graph-avatar--small" style={{ background: laneColor(lane) }}>
            {initials(author)}
          </span>
          <span className="ge-commit-card__sha">{shortSha}</span>
          {date ? <span className="ge-commit-card__date">{shortDate(date, now)}</span> : null}
        </span>
        <span className="ge-commit-card__subject">{subject}</span>
        <span className="ge-commit-card__meta">
          {author}
          {author ? ' · ' : ''}
          {parents.length === 0 ? 'Root commit' : parents.length > 1 ? 'Parents ' : 'Parent '}
          <span className="ge-mono">{parents.join(', ')}</span>
        </span>
      </div>
      <div className="ge-commit-side__count">
        <span className="ge-grow">{s ? (files.length === 1 ? '1 file changed' : `${files.length} files changed`) : 'Changed files'}</span>
        {added || removed ? <DiffStat {...(added ? { added } : {})} {...(removed ? { removed } : {})} /> : null}
      </div>
      <div className="ge-dsp__scroll ge-commit-side__files">
        {files.map((f) => (
          <FileRow
            key={f.path}
            title={f.title}
            path={f.displayPath}
            mark={{ kind: 'status', status: f.status }}
            selected={f.path === file?.path}
            trailing={
              f.additions || f.deletions ? (
                <DiffStat {...(f.additions ? { added: f.additions } : {})} {...(f.deletions ? { removed: f.deletions } : {})} />
              ) : undefined
            }
            onPress={() => open(f.path)}
          />
        ))}
        {s && files.length === 0 ? <p className="ge-dsp__empty">No pages or assets in the docs changed in this commit.</p> : null}
      </div>
    </section>
  );

  return (
    <AppShell side={side}>
      <div data-testid="screen-commit" className="ge-commit-screen">
        <header className="ge-commit-head ge-titlebar ge-titlebar--end ge-titlebar--divider">
          <nav aria-label="Breadcrumb" className="ge-commit-head__crumbs">
            <ol>
              <li>
                <Button variant="ghost" size={28} hint="Press to go back to the git graph" onPress={back}>
                  Git graph
                </Button>
              </li>
              <li aria-hidden="true" className="ge-commit-head__sep">
                /
              </li>
              <li className="ge-mono">{shortSha}</li>
              {file ? (
                <>
                  <li aria-hidden="true" className="ge-commit-head__sep">
                    /
                  </li>
                  <li aria-current="page" className="ge-commit-head__file">
                    {file.title}
                  </li>
                </>
              ) : null}
            </ol>
          </nav>
          {files.length > 0 ? (
            <>
              <span className="ge-commit-head__count" aria-live="polite">
                File {index + 1} of {files.length}
              </span>
              <IconButton
                icon="arrow-up"
                size={28}
                iconSize={14}
                appearance="bordered"
                label="Previous file"
                hint="Press to show the previous file of this commit"
                isDisabled={index === 0}
                onPress={() => files[index - 1] && open(files[index - 1]!.path)}
              />
              <IconButton
                icon="arrow-down"
                size={28}
                iconSize={14}
                appearance="bordered"
                label="Next file"
                hint="Press to show the next file of this commit"
                isDisabled={index >= files.length - 1}
                onPress={() => files[index + 1] && open(files[index + 1]!.path)}
              />
            </>
          ) : null}
        </header>
        <PageDiffPanel
          key={file?.path ?? ''}
          variant="changes"
          diff={diffValue}
          status={
            session.status === 'error'
              ? 'error'
              : diff.status === 'error'
                ? 'error'
                : diffValue
                  ? 'ready'
                  : session.status === 'ready' && !file
                    ? 'ready'
                    : 'loading'
          }
          error={session.status === 'error' ? session.error : diff.status === 'error' ? diff.error : undefined}
          onRetry={() => (session.status === 'error' ? session.refresh() : diff.refresh())}
          placeholder={
            <p className="ge-dv-message">
              <strong>Nothing to show</strong>
              This commit changed no pages or assets in the docs.
            </p>
          }
        />
      </div>
    </AppShell>
  );
}
