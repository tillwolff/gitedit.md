import { useState, type ReactNode } from 'react';
import { Button as AriaButton } from 'react-aria-components';
import { Button, Callout, DialogBody, DialogFooter, DialogHeader, Icon, IconButton, InfoNote, Modal, Spinner, StatusLetter, withHint } from '@gitedit/ui';
import { useObservable, useQuery, useServices } from '../services/context';
import { describeError } from '../services/errors';
import { plural } from '../services/format';
import type { BranchSummaryView, MergePreviewView } from '../services/types';
import { navigate, setOverlay, useLocation } from '../router';
import { workPhrase } from '../screens/merge/model';
import { shownBranch } from '../dialogs/branch/names';
import { PutBackButton } from '../dialogs/branch/PutBackButton';
import { BranchPicker } from './BranchPicker';
import './MergeStart.css';

/**
 * Merge branches (design-specs/MergeStart.md; FR-GIT-07 entry, FR-GIT-06 pull request, FR-GIT-04 set aside, FR-GIT-14).
 * A 580 px modal over the current page: From and Into cards (each opens the BranchPicker in its `choose` mode, "Use …";
 * Cancel there returns here), the swap button, then either the dry-run preview ("What will happen": clean pages and
 * pages that need a decision) or, when Into is protected, the boxed alert that a pull request opens on GitHub
 * instead. The info note says what is set aside during the merge. Footer: Cancel and Start merge / Open pull request.
 *
 * URL: `overlay=merge-start`, optional `o.from` / `o.into` (deep links, gallery) or `o.dir=out` (bring the current
 * branch into the default branch, the board's `direction: 'out'`).
 *
 * States the board leaves open (copy proposed here): checking (spinner), already up to date, blocked (same branch,
 * unrelated histories, a merge already in progress → "Open the merge"), dry-run error, start/PR failure.
 */
export function MergeStart() {
  const services = useServices();
  const git = useObservable(services.git.state);
  const { overlayParams } = useLocation();
  // While a pull is stopped, the branch being rebased (HEAD is detached until it ends; FR-GIT-14).
  const current = git ? shownBranch(git).name : '';
  const main = git?.defaultBranch ?? 'main';
  // The user's choice; until then the default direction (main into the current branch, or `o.dir=out`).
  const [chosen, setPair] = useState<{ readonly from: string; readonly into: string } | null>(null);
  const out = overlayParams['dir'] === 'out';
  const pair = chosen ?? { from: overlayParams['from'] ?? (out ? current : main), into: overlayParams['into'] ?? (out ? main : current) };
  const [choosing, setChoosing] = useState<'from' | 'into' | null>(null);
  const [busy, setBusy] = useState<'start' | 'pr' | null>(null);
  // `cause`: the error itself, for Put my changes back when the changes the merge set aside are kept in a stash entry.
  const [error, setError] = useState<{ readonly title: string; readonly message: string; readonly cause: unknown } | null>(null);
  const { from, into } = pair;
  const preview = useQuery(() => services.merge.preview({ from, into }), [from, into]);
  const p = preview.status === 'ready' ? preview.value : null;

  const close = () => setOverlay(null);
  const back = () => setOverlay('branch-menu');
  const fail = (err: unknown) => {
    const g = describeError(err);
    setError({ title: g.title, message: g.message, cause: err });
  };
  const start = () => {
    setError(null);
    setBusy('start');
    services.merge.start({ from, into }).result.then(
      () => navigate({ screen: 'merge' }),
      (err: unknown) => {
        setBusy(null);
        fail(err);
      },
    );
  };
  const openPullRequest = () => {
    setError(null);
    setBusy('pr');
    services.merge
      .openPullRequest({ head: from, base: into })
      .then((r) => services.system.openExternal(r.url))
      .then(close, (err: unknown) => {
        setBusy(null);
        fail(err);
      });
  };

  const inProgress = p?.blocked?.reason === 'operation-in-progress';
  const primary = primaryAction(p, busy);
  const onPrimary = inProgress ? () => navigate({ screen: 'merge' }) : p?.intoProtected ? openPullRequest : start;

  if (choosing)
    return (
      <BranchPicker
        mode="choose"
        title={choosing === 'from' ? 'Choose the branch to merge from' : 'Choose the branch to merge into'}
        initialPick={choosing === 'from' ? from : into}
        exclude={[choosing === 'from' ? into : from]}
        onChoose={(name) => {
          setPair(choosing === 'from' ? { from: name, into } : { from, into: name });
          setError(null);
        }}
        onClose={() => setChoosing(null)}
        onCancel={() => setChoosing(null)}
      />
    );

  return (
    <Modal isOpen width={580} top={96} className="ge-ms" onOpenChange={(open) => (open ? undefined : close())}>
      <DialogHeader title="Merge branches" hideClose>
        <IconButton icon="x" iconSize={16} label="Close" hint="Press to close" onPress={back} />
      </DialogHeader>
      <DialogBody>
        <div className="ge-ms-grid">
          <span className="ge-ms-caption" style={{ gridColumn: 1 }}>
            From
          </span>
          <span className="ge-ms-caption" style={{ gridColumn: 3 }}>
            Into
          </span>
          <BranchCard
            column={1}
            name={from}
            summary={p?.from ?? null}
            note={fromNote(p, from, current)}
            hint="Press to choose the branch to merge from"
            onPress={() => setChoosing('from')}
          />
          <span className="ge-ms-swap">
            <IconButton
              icon="swap"
              iconSize={16}
              strokeWidth={2}
              label="Swap From and Into"
              hint="Press to swap the two branches"
              onPress={() => {
                setPair({ from: into, into: from });
                setError(null);
              }}
            />
          </span>
          <BranchCard
            column={3}
            name={into}
            summary={p?.into ?? null}
            note={intoNote(p, into, current)}
            hint="Press to choose the branch to merge into"
            onPress={() => setChoosing('into')}
          />
        </div>
        {p?.intoProtected ? (
          <Callout label="Protected branch" title={`${into} is protected.`}>
            GitEdit.md opens a pull request on GitHub instead, so your team can review the change before it lands.
          </Callout>
        ) : (
          <Preview state={preview.status} preview={p} error={preview.status === 'error' ? preview.error : null} />
        )}
        {p && !p.blocked && !p.upToDate ? <WorkNote wip={p.workInProgress} /> : null}
        {error ? (
          <div role="alert" className="ge-ms-error">
            <Icon name="alert-circle" size={14} strokeWidth={2} />
            <div className="ge-ms-error__body">
              <span>
                <strong>{error.title}.</strong> {error.message}
              </span>
              <PutBackButton error={error.cause} onBack={() => setError(null)} />
            </div>
          </div>
        ) : null}
      </DialogBody>
      <DialogFooter>
        <Button size={36} onPress={back}>
          Cancel
        </Button>
        <Button size={36} variant="primary" autoFocus isDisabled={primary.disabled} onPress={onPrimary}>
          {primary.label}
        </Button>
      </DialogFooter>
    </Modal>
  );
}

/** The primary button: "Start merge", "Open pull request" (protected Into), "Open the merge" (one is in progress). */
export function primaryAction(p: MergePreviewView | null, busy: 'start' | 'pr' | null): { readonly label: string; readonly disabled: boolean } {
  if (busy === 'start') return { label: 'Starting merge…', disabled: true };
  if (busy === 'pr') return { label: 'Opening pull request…', disabled: true };
  if (!p) return { label: 'Start merge', disabled: true };
  if (p.blocked?.reason === 'operation-in-progress') return { label: 'Open the merge', disabled: false };
  if (p.intoProtected) return { label: 'Open pull request', disabled: p.blocked !== null };
  return { label: 'Start merge', disabled: p.blocked !== null || p.upToDate };
}

/** From note: "3 commits you don't have yet" (singular for 1), or "The branch you're on". */
export function fromNote(p: MergePreviewView | null, name: string, current: string): string | null {
  if (name === current) return "The branch you're on";
  if (!p) return null;
  return `${plural(p.commitsToBring, 'commit')} you don't have yet`;
}

/** Into note: "The branch you're on", "Protected branch". */
export function intoNote(p: MergePreviewView | null, name: string, current: string): string | null {
  if (name === current) return "The branch you're on";
  if (p?.into.isProtected) return 'Protected branch';
  return null;
}

function BranchCard({
  column,
  name,
  summary,
  note,
  hint,
  onPress,
}: {
  readonly column: number;
  readonly name: string;
  readonly summary: BranchSummaryView | null;
  readonly note: string | null;
  readonly hint: `Press to ${string}`;
  readonly onPress: () => void;
}) {
  return (
    <span className="ge-ms-card-slot" style={{ gridColumn: column }}>
      {withHint(
        <AriaButton className="ge-ms-card" aria-haspopup="dialog" onPress={onPress}>
          <span className="ge-ms-card__row">
            <span className="ge-ms-card__name">{name}</span>
            {summary?.isProtected ? (
              <span className="ge-ms-card__lock" title="Protected branch">
                <Icon name="lock" size={12} strokeWidth={2} label="Protected branch" />
              </span>
            ) : null}
            {summary ? <span className="ge-ms-card__sha">{summary.shortSha}</span> : null}
          </span>
          {note ? <span className="ge-ms-card__note">{note}</span> : null}
        </AriaButton>,
        hint,
      )}
    </span>
  );
}

function Preview({
  state,
  preview,
  error,
}: {
  readonly state: 'loading' | 'ready' | 'error';
  readonly preview: MergePreviewView | null;
  readonly error: unknown;
}) {
  let body: ReactNode;
  let foot = true;
  if (state === 'error') {
    const g = describeError(error);
    foot = false;
    body = (
      <PreviewRow mark={<Icon name="alert-triangle" size={13} strokeWidth={2.2} />} danger>
        {g.title}. {g.message}
      </PreviewRow>
    );
  } else if (!preview) {
    foot = false;
    body = <PreviewRow mark={<Spinner size={13} label="Checking" />}>Checking what will happen…</PreviewRow>;
  } else if (preview.blocked) {
    foot = false;
    body = (
      <PreviewRow mark={<Icon name="alert-triangle" size={13} strokeWidth={2.2} />} danger>
        {preview.blocked.message}
      </PreviewRow>
    );
  } else if (preview.upToDate) {
    foot = false;
    body = (
      <PreviewRow mark={<Icon name="check" size={13} strokeWidth={2.4} />}>
        Nothing to merge. {preview.into.name} already has everything from {preview.from.name}.
      </PreviewRow>
    );
  } else {
    const clean = preview.clean;
    const conflicted = preview.conflicted;
    body = (
      <>
        {clean.length > 0 ? (
          <PreviewRow mark={<StatusLetter status="M" />} names={clean.map((c) => c.title).join(', ')}>
            {countPhrase(clean)} {clean.length === 1 ? 'merges' : 'merge'} cleanly
          </PreviewRow>
        ) : null}
        {conflicted.length > 0 ? (
          <PreviewRow mark={<Icon name="alert-triangle" size={13} strokeWidth={2.2} />} danger names={conflicted.map((c) => c.title).join(', ')}>
            {countPhrase(conflicted)} {conflicted.length === 1 ? 'needs' : 'need'} your decision
          </PreviewRow>
        ) : null}
        {clean.length === 0 && conflicted.length === 0 ? (
          <PreviewRow mark={<Icon name="check" size={13} strokeWidth={2.4} />}>No pages change. Only other files are merged.</PreviewRow>
        ) : null}
      </>
    );
  }
  return (
    <section aria-label="Preview" className="ge-ms-preview" aria-busy={state === 'loading' || undefined}>
      <div className="ge-ms-preview__title">What will happen</div>
      <ul className="ge-ms-preview__list">{body}</ul>
      {foot ? (
        <p className="ge-ms-preview__foot">
          You resolve conflicts page by page. Nothing is committed until you finish the merge, and you can cancel at any time.
        </p>
      ) : null}
    </section>
  );
}

/**
 * "3 pages", "1 asset", "2 pages and 1 asset": assets (images, diagrams, other files) are counted on their own, also
 * while the page tree hides them, so the preview names everything the merge brings.
 */
export function countPhrase(items: readonly { readonly kind: 'page' | 'asset' }[]): string {
  const pages = items.filter((i) => i.kind === 'page').length;
  const assets = items.length - pages;
  if (assets === 0) return plural(pages, 'page');
  if (pages === 0) return plural(assets, 'asset');
  return `${plural(pages, 'page')} and ${plural(assets, 'asset')}`;
}

function PreviewRow({
  mark,
  names,
  danger,
  children,
}: {
  readonly mark: ReactNode;
  readonly names?: string;
  readonly danger?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <li className="ge-ms-preview__row">
      <span className={`ge-ms-preview__mark${danger ? ' is-danger' : ''}`}>{mark}</span>
      <span className="ge-ms-preview__text">{children}</span>
      {names ? (
        <span className="ge-ms-preview__names" title={names}>
          {names}
        </span>
      ) : null}
    </li>
  );
}

/**
 * "Your 4 uncommitted changes are set aside during the merge and put back afterwards." Edits are on disk as they are
 * made (D-36), so the uncommitted changes are all the work there is.
 */
export function workNoteText(wip: { readonly uncommittedChanges: number }): string | null {
  const w = workPhrase(wip);
  return w ? `${w.text} ${w.plural ? 'are' : 'is'} set aside during the merge and put back afterwards.` : null;
}

function WorkNote({ wip }: { readonly wip: { readonly uncommittedChanges: number } }) {
  const text = workNoteText(wip);
  return text ? <InfoNote>{text}</InfoNote> : null;
}
