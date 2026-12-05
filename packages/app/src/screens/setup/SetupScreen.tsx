import { useEffect, useEffectEvent, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Badge, Button, Icon, Spinner, cx, type IconName } from '@gitedit/ui';
import { useQuery, useServices } from '../../services/context';
import { plural } from '../../services/format';
import type { DocsRootCandidate, DocsRootPreview, DocsRootScope } from '../../services/types';
import { navigate } from '../../router';
import { RepoNotice, hostBasename, markdownFileCount, noticeFromError, useRepositoryOpener, type RepoNoticeState } from '../../dialogs/repo';
import './setup.css';

const PREVIEW_ICON: Record<'page' | 'folderPage' | 'folder', IconName> = { page: 'page', folderPage: 'folder-page', folder: 'folder' };

/** `repo root` for the repository root, else the option label (`docs/`). */
function rootLabelOf(c: DocsRootCandidate | undefined): string {
  if (!c) return '';
  return c.path === '' ? 'repo root' : c.label;
}

/**
 * Open repository · choose docs root (design-specs/Setup.md), "Step 2 of 2" after the folder dialog or a clone.
 * - Docs-root radio cards with Markdown counts and the Suggested badge (FR-REPO-05, FR-REPO-08 counts honour
 *   `.gitignore`); the suggested root is preselected.
 * - Preview card: the top level of the page tree the root produces (FR-TREE-01/02/03/04), or the dashed placeholder
 *   while it is computed or not available.
 * - Scope (FR-REPO-06): "Only for me" (the default, nothing is stored in the repository) keeps a local override,
 *   "For everyone" writes `.gitedit/config.yml` (uncommitted, shows in Changes); then the repository opens at that root.
 * - Back / Cancel / Esc return to Welcome without writing anything; Enter opens.
 */
export function SetupScreen({ absPath }: { readonly absPath: string }) {
  const services = useServices();
  const opener = useRepositoryOpener();
  const info = useQuery(() => services.repositories.inspect(absPath), [absPath]);
  const candidates = useQuery(() => services.repositories.docsRootCandidates(absPath), [absPath]);
  const [picked, setPicked] = useState<string | null>(null);
  const [scope, setScope] = useState<DocsRootScope>('local');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<RepoNoticeState | null>(null);

  const list = candidates.status === 'ready' ? candidates.value : [];
  const fallback = list.find((c) => c.suggested) ?? list[0];
  const selected = list.find((c) => c.path === picked) ?? fallback;
  const root = selected?.path ?? null;
  const rootLabel = rootLabelOf(selected);

  const preview = useQuery<DocsRootPreview | null>(
    () => (root === null ? Promise.resolve(null) : services.repositories.previewDocsRoot(absPath, root)),
    [absPath, root],
  );
  const previewForRoot = preview.status === 'ready' && preview.value && preview.value.root === root ? preview.value : null;
  const pageCount = previewForRoot?.pageCount ?? selected?.markdownFileCount ?? 0;

  const cancel = () => navigate({ screen: 'welcome' });
  const onEscape = useEffectEvent((e: KeyboardEvent) => {
    if (e.key !== 'Escape' || e.defaultPrevented || saving || opener.dialogs) return;
    if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
    cancel();
  });
  useEffect(() => {
    window.addEventListener('keydown', onEscape);
    return () => window.removeEventListener('keydown', onEscape);
  }, []);

  const confirm = async (e?: FormEvent) => {
    e?.preventDefault();
    if (root === null || saving) return;
    setSaving(true);
    setNotice(null);
    try {
      const result = await services.repositories.confirmDocsRoot(absPath, { root, scope });
      opener.land(result);
    } catch (err) {
      setNotice(
        noticeFromError(err, {
          retry: () => void confirm(),
          openSettings: (route) => navigate(route),
          copyDetails: (t) => void services.system.copyText(t),
        }),
      );
    } finally {
      setSaving(false);
    }
  };

  /** Enter on a radio opens too (browsers only submit implicitly from text fields). */
  const onRadioEnter = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    void confirm();
  };

  const repoName = info.status === 'ready' ? info.value.displayName : hostBasename(absPath);
  const repoPath = info.status === 'ready' ? info.value.displayPath : absPath;

  return (
    <div className="ge-docsroot" data-testid="screen-setup" aria-busy={saving}>
      <header className="ge-docsroot__header ge-titlebar ge-titlebar--end">
        <Button variant="ghost" icon="arrow-left" iconSize={16} hint="Press to go back to the start screen" onPress={cancel} className="ge-docsroot__back">
          Back
        </Button>
        <span aria-hidden="true" className="ge-docsroot__divider" />
        <span className="ge-docsroot__repo-name">{repoName}</span>
        <span className="ge-docsroot__repo-path">{repoPath}</span>
      </header>

      <div className="ge-docsroot__body">
        <div className="ge-docsroot__row">
          <section aria-labelledby="setup-title" className="ge-docsroot__main">
            <div className="ge-docsroot__step">Open repository · Step 2 of 2</div>
            <h1 id="setup-title" className="ge-docsroot__title">
              Where do your docs live?
            </h1>
            <p className="ge-docsroot__lead">GitEdit.md shows only the pages inside the docs root. You can change it later.</p>

            <form onSubmit={(e) => void confirm(e)} className="ge-docsroot__form">
              <fieldset className="ge-docsroot__roots" aria-busy={candidates.status === 'loading'}>
                <legend className="ge-visually-hidden">Docs root</legend>
                {candidates.status === 'loading' ? (
                  // A div: the spinner is a div (a progress bar), which a paragraph can not hold.
                  <div className="ge-docsroot__loading">
                    <Spinner label="Looking for Markdown folders" /> Looking for Markdown folders…
                  </div>
                ) : null}
                {candidates.status === 'error' ? (
                  <RepoNotice notice={noticeFromError(candidates.error, { retry: candidates.refresh, openSettings: (route) => navigate(route) })} />
                ) : null}
                {list.map((c) => {
                  const checked = c.path === root;
                  return (
                    <label key={c.id} className={cx('ge-docsroot__option', checked && 'is-selected')}>
                      <input
                        type="radio"
                        name="docs-root"
                        value={c.id}
                        checked={checked}
                        onChange={() => setPicked(c.path)}
                        onKeyDown={onRadioEnter}
                        className="ge-docsroot__radio"
                      />
                      <Icon name="folder" size={16} strokeWidth={1.8} className="ge-docsroot__option-icon" />
                      <span className="ge-docsroot__option-label">{c.label}</span>
                      {c.suggested ? <Badge>Suggested</Badge> : null}
                      <span className="ge-docsroot__option-count">{markdownFileCount(c.markdownFileCount)}</span>
                    </label>
                  );
                })}
              </fieldset>

              <fieldset className="ge-docsroot__scope">
                <legend className="ge-docsroot__legend">Save this choice</legend>
                <label className="ge-docsroot__scope-option">
                  <input
                    type="radio"
                    name="scope"
                    value="local"
                    checked={scope === 'local'}
                    onChange={() => setScope('local')}
                    onKeyDown={onRadioEnter}
                    className="ge-docsroot__radio"
                  />
                  <span className="ge-docsroot__scope-title">Only for me</span>
                  <span className="ge-docsroot__scope-description">Stored in your local settings. The repository is not changed.</span>
                </label>
                <label className="ge-docsroot__scope-option">
                  <input
                    type="radio"
                    name="scope"
                    value="shared"
                    checked={scope === 'shared'}
                    onChange={() => setScope('shared')}
                    onKeyDown={onRadioEnter}
                    className="ge-docsroot__radio"
                  />
                  <span className="ge-docsroot__scope-title">For everyone</span>
                  <span className="ge-docsroot__scope-description">
                    Writes <span className="ge-docsroot__file">.gitedit/config.yml</span>, which you commit with your next change.
                  </span>
                </label>
              </fieldset>

              {notice ? (
                <div className="ge-docsroot__notice">
                  <RepoNotice notice={notice} onDismiss={() => setNotice(null)} />
                </div>
              ) : null}
              {opener.notice ? (
                <div className="ge-docsroot__notice">
                  <RepoNotice notice={opener.notice} onDismiss={() => opener.showNotice(null)} />
                </div>
              ) : null}

              <div className="ge-docsroot__buttons">
                <Button variant="primary" size={42} type="submit" trailingIcon="arrow-right" isDisabled={root === null || saving}>
                  {saving ? 'Opening…' : root === null ? 'Open' : `Open ${rootLabel}`}
                </Button>
                <Button size={42} onPress={cancel} isDisabled={saving}>
                  Cancel
                </Button>
              </div>
            </form>
          </section>

          <section aria-labelledby="preview-title" className="ge-docsroot__preview">
            <h2 id="preview-title" className="ge-docsroot__preview-title">
              Preview
            </h2>
            {selected ? (
              <div className="ge-docsroot__summary">
                <span className="ge-docsroot__summary-root">{rootLabel}</span>
                <span className="ge-docsroot__summary-count">{plural(pageCount, 'page')}</span>
              </div>
            ) : null}
            {previewForRoot?.nodes ? (
              <ul className="ge-docsroot__tree" aria-label={`Top level of ${rootLabel}`}>
                {previewForRoot.nodes.map((n, i) => (
                  <li key={`${n.kind}:${n.title}:${i}`} className="ge-docsroot__tree-row" style={{ paddingLeft: 8 + n.depth * 16 }}>
                    <Icon name={PREVIEW_ICON[n.kind]} size={16} strokeWidth={1.8} className="ge-docsroot__tree-icon" />
                    <span className="ge-docsroot__tree-title">{n.title}</span>
                    <span className="ge-docsroot__tree-meta">{n.meta}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="ge-docsroot__placeholder">
                {selected ? `The page tree for ${rootLabel} is built when you open it.` : 'The page tree is built when you open the repository.'}
              </div>
            )}
            <ul className="ge-docsroot__checklist">
              <li>
                <Icon name="check" size={14} strokeWidth={2.2} className="ge-docsroot__check" />
                Folders with a README.md or index.md become folder pages.
              </li>
              <li>
                <Icon name="check" size={14} strokeWidth={2.2} className="ge-docsroot__check" />
                Files ignored by .gitignore stay hidden.
              </li>
              <li>
                <Icon name="check" size={14} strokeWidth={2.2} className="ge-docsroot__check" />
                Opening changes no files.
              </li>
            </ul>
          </section>
        </div>
      </div>
      {opener.dialogs}
    </div>
  );
}
