import { useState } from 'react';
import { Button as AriaButton } from 'react-aria-components';
import { Button, DialogBody, DialogFooter, DialogHeader, Icon, Modal, TextLink, withHint } from '@gitedit/ui';
import { useServices } from '../services/context';
import type { RepoPath } from '../services/types';
import { DESKTOP_DOWNLOAD_URL } from './invites';
import './web.css';

/** `2 files left out` (the tree's footer card). */
export function leftOutTitle(n: number): string {
  return `${n} ${n === 1 ? 'file' : 'files'} left out`;
}

/**
 * Files the web app's clone left out (WebLeftOut; D-60): each alone was over the browser's download limit
 * (`CurrentRepository.leftOut`), so this copy of the repository does not have them. The page tree's footer shows a card
 * that says how many; pressing it lists them, with the desktop app as the way to see them. Nothing shows while the
 * list is empty (always on the desktop).
 */
export function LeftOutCard({ files }: { readonly files: readonly RepoPath[] }) {
  const [open, setOpen] = useState(false);
  if (files.length === 0) return null;
  return (
    <>
      {withHint(
        <AriaButton
          className="ge-tree__changes ge-tree__left-out"
          aria-label={`${leftOutTitle(files.length)}, too large for the browser`}
          onPress={() => setOpen(true)}
        >
          <Icon name="alert-triangle" size={16} strokeWidth={1.9} className="ge-tree__left-out-icon" />
          <span className="ge-tree__changes-text">
            <strong>{leftOutTitle(files.length)}</strong>
            <span>Too large for the browser</span>
          </span>
          <Icon name="chevron-right" size={16} strokeWidth={2} />
        </AriaButton>,
        'Press to see which files this browser does not have',
        'top',
      )}
      {open ? <LeftOutDialog files={files} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

/** The list behind {@link LeftOutCard} (480 wide). */
export function LeftOutDialog({ files, onClose }: { readonly files: readonly RepoPath[]; readonly onClose: () => void }) {
  const services = useServices();
  return (
    <Modal
      isOpen
      width={480}
      top={96}
      onOpenChange={(isOpen) => {
        if (!isOpen) onClose();
      }}
    >
      <DialogHeader title={files.length === 1 ? 'A file is too large for the browser' : 'Some files are too large for the browser'} onClose={onClose} />
      <DialogBody>
        <div className="ge-left-out">
          <p>
            {files.length === 1 ? 'This file is' : 'These files are'} in the repository on your git host, but each is too large to download into a browser tab,
            so this browser doesn’t have {files.length === 1 ? 'it' : 'them'}. Pages that show {files.length === 1 ? 'it' : 'them'} show an empty space instead.
            The desktop app opens every file.
          </p>
          <ul className="ge-left-out__list" aria-label="Files left out">
            {files.map((f) => (
              <li key={f} className="ge-mono">
                {f}
              </li>
            ))}
          </ul>
        </div>
      </DialogBody>
      <DialogFooter
        start={
          <TextLink hint="Press to open the desktop app's downloads" onPress={() => void services.system.openExternal(DESKTOP_DOWNLOAD_URL).catch(() => {})}>
            Get the desktop app
          </TextLink>
        }
      >
        <Button variant="primary" size={36} onPress={onClose}>
          Done
        </Button>
      </DialogFooter>
    </Modal>
  );
}
