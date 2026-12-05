import { Suspense, useEffect, useRef, useState } from 'react';
import { Button, ConfirmDialog, ListBox, Option, Spinner } from '@gitedit/ui';
import { useObservable, useServices } from '../../services/context';
import { describeError } from '../../services/errors';
import { draftTimeLabel, plural } from '../../services/format';
import { parseLocation, setOverlay, useLocation } from '../../router';
import { CompareDialog } from '../../components/compare/CompareDialog';
import { combinedRecoveryItems, type RecoveryItem } from './items';
import './sources';

/**
 * "Recover unsaved changes" (`overlay=recovery`, `o.item=<key>` preselects; NFR-05, D-28, D-36). Not on a board. Since
 * D-36 every edit is written as it is made, so this lists only the drafts earlier versions of GitEdit.md kept, of every
 * kind (pages; diagrams register their own source), and for the selected one shows what would come back next to what
 * is on disk, side by side, before anything is decided:
 *
 * - Restore: the draft is written into the file (pages: through the open editor when the page is open; diagrams: the
 *   editor opens with it and writes it), and the item's editor opens.
 * - Discard (confirmed): the draft is deleted; the file stays as it is. Discard all (confirmed) does it for every item.
 * - Decide later (Escape, close): nothing changes; the drafts stay and the status bar's kept-drafts button leads back.
 *
 * Opens by itself once after a repository opened with such drafts (`RecoveryPrompt`).
 */
export function RecoveryDialog() {
  const services = useServices();
  const { overlayParams } = useLocation();
  const [items$] = useState(() => combinedRecoveryItems(services));
  const items = useObservable(items$);
  const asked = overlayParams['item'] ?? null;
  const [selectedKey, setSelectedKey] = useState<string | null>(asked);
  const [seenAsked, setSeenAsked] = useState(asked);
  if (asked !== seenAsked) {
    // Opened again for another item (`o.item`) while open.
    setSeenAsked(asked);
    if (asked) setSelectedKey(asked);
  }
  const selected = items.find((i) => i.key === selectedKey) ?? items[0] ?? null;
  const [confirm, setConfirm] = useState<'one' | 'all' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const close = () => setOverlay(null);

  // The last item was restored or discarded (here or elsewhere): nothing left to decide.
  const hadItems = useRef(items.length > 0);
  useEffect(() => {
    if (items.length > 0) hadItems.current = true;
    else if (hadItems.current) setOverlay(null);
  }, [items.length]);

  const run = async (what: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await what();
    } catch (err) {
      setError(describeError(err).message);
    } finally {
      setBusy(false);
    }
  };
  const restore = (item: RecoveryItem) =>
    void run(async () => {
      await item.restore();
      // Pages navigate to their editor (which closes the overlay); other kinds may stay on the screen.
      if (parseLocation(location.hash).overlay === 'recovery') setOverlay(null);
    });
  const discard = (item: RecoveryItem) => {
    const next = items.find((i) => i.key !== item.key) ?? null;
    void run(async () => {
      await item.discard();
      setSelectedKey(next?.key ?? null);
    });
  };
  const discardAll = () =>
    void run(async () => {
      for (const item of items) await item.discard();
    });

  const aside =
    items.length > 0 ? (
      <>
        <h3 className="ge-recovery-list__heading" id="ge-recovery-list-heading">
          {plural(items.length, 'file')} with unsaved changes
        </h3>
        <ListBox<RecoveryItem>
          aria-labelledby="ge-recovery-list-heading"
          aria-label="Files with unsaved changes"
          items={items}
          selectionMode="single"
          disallowEmptySelection
          selectedKeys={selected ? [selected.key] : []}
          onSelectionChange={(keys) => {
            if (keys === 'all') return;
            const k = [...keys][0];
            if (typeof k === 'string') setSelectedKey(k);
          }}
          className="ge-recovery-list"
        >
          {(item) => (
            <Option<RecoveryItem>
              id={item.key}
              density="commit"
              icon={item.icon}
              textValue={item.title}
              description={item.description}
              descriptionMono
              meta={draftTimeLabel(item.savedAt)}
            >
              {item.title}
            </Option>
          )}
        </ListBox>
      </>
    ) : undefined;

  return (
    <>
      <CompareDialog
        data-testid="recovery-dialog"
        title="Recover unsaved changes"
        description={
          items.length > 0
            ? 'An earlier version of GitEdit kept these changes as drafts; they are not in the files. GitEdit now saves every change as you type. Compare each draft with the file on disk, then restore or discard it.'
            : undefined
        }
        aside={aside}
        onDismiss={close}
        closeHint="Press to decide later; the drafts are kept"
        footerStart={
          <>
            {error ? (
              <span role="alert" className="ge-recovery-error">
                {error}
              </span>
            ) : items.length > 0 ? (
              'Drafts are kept until you restore or discard them.'
            ) : null}
            {items.length > 1 ? (
              <Button variant="ghost" size={32} isDisabled={busy} onPress={() => setConfirm('all')} hint="Press to discard every kept draft">
                Discard all…
              </Button>
            ) : null}
          </>
        }
        actions={
          <>
            {busy ? <Spinner size={14} label="Working" /> : null}
            <Button size={36} onPress={close} hint="Press to close and decide later; nothing is lost">
              Decide later
            </Button>
            {selected ? (
              <>
                <Button
                  size={36}
                  isDisabled={busy}
                  onPress={() => setConfirm('one')}
                  hint={`Press to delete this draft and keep the ${selected.noun} as it is on disk`}
                >
                  Discard
                </Button>
                <Button
                  variant="primary"
                  size={36}
                  isDisabled={busy}
                  onPress={() => restore(selected)}
                  hint={`Press to write these changes into the ${selected.noun} and open it`}
                >
                  Restore
                </Button>
              </>
            ) : null}
          </>
        }
      >
        {selected ? (
          <Suspense
            fallback={
              <div className="ge-recovery-empty">
                <Spinner label="Loading the comparison" />
              </div>
            }
          >
            {selected.renderCompare()}
          </Suspense>
        ) : (
          <div className="ge-recovery-empty" data-testid="recovery-empty">
            <strong>Nothing to recover</strong>
            Every change was saved or discarded.
          </div>
        )}
      </CompareDialog>
      {selected ? (
        <ConfirmDialog
          isOpen={confirm === 'one'}
          onOpenChange={(open) => {
            if (!open) setConfirm(null);
          }}
          title={`Discard the unsaved changes to “${selected.title}”?`}
          confirmLabel="Discard"
          destructive
          onConfirm={() => discard(selected)}
        >
          {`The draft (${draftTimeLabel(selected.savedAt)}) is deleted. The ${selected.noun} stays as it is on disk. This cannot be undone.`}
        </ConfirmDialog>
      ) : null}
      <ConfirmDialog
        isOpen={confirm === 'all'}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
        title={`Discard all ${plural(items.length, 'draft')}?`}
        confirmLabel="Discard all"
        destructive
        onConfirm={discardAll}
      >
        Every kept draft is deleted. The files stay as they are on disk. This cannot be undone.
      </ConfirmDialog>
    </>
  );
}
