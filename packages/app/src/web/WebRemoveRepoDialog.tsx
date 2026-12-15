import { useEffect, useState } from 'react';
import { Banner, Button, DialogBody, DialogFooter, DialogHeader, Modal } from '@gitedit/ui';
import { isGitEditError } from '@gitedit/platform';
import { useServices } from '../services/context';
import { describeError, toAppErrorView } from '../services/errors';
import type { LocalOnlyWorkView, RecentRepository } from '../services/types';
import { saveZip } from './UnpushedBanner';
import './web.css';

/**
 * "3 commits on 2 branches, changes to 1 file and 1 set of set-aside changes are not pushed yet. They will be lost.":
 * the parts that are not zero.
 */
export function localOnlyText(work: LocalOnlyWorkView): string | null {
  const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  const parts: string[] = [];
  if (work.commits > 0) parts.push(`${n(work.commits, 'commit', 'commits')}${work.branches > 1 ? ` on ${n(work.branches, 'branch', 'branches')}` : ''}`);
  if (work.files > 0) parts.push(`changes to ${n(work.files, 'file', 'files')}`);
  if (work.stashes > 0) parts.push(`${n(work.stashes, 'set', 'sets')} of set-aside changes`);
  if (parts.length === 0) return null;
  const text = parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)!}`;
  // One thing, not a list: "1 commit is", "1 set of set-aside changes is".
  const one = parts.length === 1 && (work.commits === 1 || work.stashes === 1);
  return `${text.charAt(0).toUpperCase()}${text.slice(1)} ${one ? 'is' : 'are'} not pushed yet. ${one ? 'It' : 'They'} will be lost.`;
}

/**
 * Removes a repository from this browser (WebRemoveRepo board; F58 security review, S1): its files, history, drafts and
 * the app's data about it. Warns about work that exists only here (S2) and offers a copy first. `LOCKED` while the
 * repository is open, here or in another tab.
 */
export function WebRemoveRepoDialog({
  repo,
  onClose,
  onRemoved,
}: {
  readonly repo: RecentRepository;
  readonly onClose: () => void;
  /** After the removal (the dialog closes; the row is gone, so the focus moves on). */
  readonly onRemoved?: () => void;
}) {
  const services = useServices();
  const repositories = services.repositories;
  const [work, setWork] = useState<LocalOnlyWorkView | null>(null);
  const [state, setState] = useState<'ready' | 'removing' | 'copying'>('ready');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    repositories.localOnlyWork?.(repo.id).then(
      (w) => live && setWork(w),
      // Not known: no warning can be given, so the removal says so instead.
      () => live && setWork({ commits: -1, branches: 0, files: 0, stashes: 0 }),
    );
    return () => {
      live = false;
    };
  }, [repositories, repo.id]);

  const unknown = work !== null && work.commits < 0;
  const warning = unknown
    ? 'This browser could not tell whether everything is pushed. Work that isn’t pushed will be lost.'
    : work
      ? localOnlyText(work)
      : null;
  const remove = async () => {
    setState('removing');
    setError(null);
    try {
      await repositories.removeFromBrowser!(repo.id);
      onClose();
      onRemoved?.();
    } catch (err) {
      // The thrower's own sentence ("The browser’s storage did not answer."), as the board shows it.
      const message = toAppErrorView(err).message;
      const why = `${message.charAt(0).toLowerCase()}${message.slice(1)}`;
      // An open repository says what to do itself; anything else may work on a second try.
      setError(`${repo.displayName} could not be removed: ${why}${isGitEditError(err, 'LOCKED') || /try again/i.test(why) ? '' : ' Try again.'}`);
      setState('ready');
    }
  };
  const copy = async () => {
    setState('copying');
    setError(null);
    try {
      saveZip(await repositories.exportCopyOf!(repo.id));
    } catch (err) {
      setError(describeError(err).message);
    } finally {
      setState('ready');
    }
  };

  return (
    <Modal
      isOpen
      width={520}
      top={120}
      onOpenChange={(isOpen) => {
        if (!isOpen && state !== 'removing') onClose();
      }}
    >
      {/* Not closed while it removes: its outcome (or why it failed) shows here. */}
      <DialogHeader title={`Remove ${repo.displayName} from this browser?`} onClose={() => state !== 'removing' && onClose()} />
      <DialogBody>
        <div className="ge-web-remove">
          <p>This deletes the downloaded copy, its drafts and its settings from this browser. Your git host keeps everything you pushed.</p>
          {warning ? (
            <Banner variant="warning" icon="alert-circle" role="status">
              {warning}
            </Banner>
          ) : null}
          {error ? (
            <Banner variant="danger" icon="alert-circle" role="alert">
              {error}
            </Banner>
          ) : null}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" size={36} hint="Press to keep the repository" isDisabled={state === 'removing'} onPress={onClose}>
          Cancel
        </Button>
        {warning && !unknown && repositories.exportCopyOf ? (
          <Button
            variant="secondary"
            size={36}
            isDisabled={state !== 'ready'}
            hint="Press to download the repository with its history as a zip file"
            onPress={() => void copy()}
          >
            {state === 'copying' ? 'Preparing…' : 'Download a copy'}
          </Button>
        ) : null}
        <Button variant="danger" size={36} isDisabled={state !== 'ready' || work === null} onPress={() => void remove()}>
          {state === 'removing' ? 'Removing…' : work === null ? 'Checking…' : 'Remove'}
        </Button>
      </DialogFooter>
    </Modal>
  );
}
