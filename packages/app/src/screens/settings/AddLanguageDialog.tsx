import { useRef, useState } from 'react';
import { Button, DialogFooter, DialogHeader, Icon, Modal, ProgressBar, SearchField } from '@gitedit/ui';
import { RepoNotice, noticeFromError } from '../../dialogs/repo/RepoNotice';
import { useObservable, useServices } from '../../services/context';
import { sizeLabel } from '../../services/format';
import type { DictionaryView } from '../../services/types';
import { cancelDictionaryDownload, dictionaryDownloads, startDictionaryDownload, type DictionaryDownload } from './dictionaryDownloads';
import { languageInUse, licenseLabel } from './model';

/**
 * "Add a spelling language" (Settings board, Spelling → "Add language…"; FR-CHECK-13): the dictionary catalogue with
 * a filter, each row with its download size and licence and one of: "✓ Built in" / "✓ Installed" (in use), "Installed"
 * + "Add" (downloaded, not in use), "Download" (downloads once, then adds it), the download's progress with Cancel, or
 * the download's error with Retry. Adding writes `settings.spellcheck.languages` at once. The web app downloads no
 * dictionaries yet (D-60; F57 brings them): it has the built-in ones, and the others say "In the desktop app" instead
 * of offering a download that would fail.
 */
export function AddLanguageDialog({ onClose }: { readonly onClose: () => void }) {
  const services = useServices();
  const settings = useObservable(services.settings.value);
  const dictionaries = useObservable(services.checks.dictionaries);
  const downloads = useObservable(dictionaryDownloads(services));
  const [filter, setFilter] = useState('');
  const [announcement, setAnnouncement] = useState('');
  const [failure, setFailure] = useState<unknown>(null);
  const filterRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const chosen = settings.spellcheck.languages;
  const canDownload = services.app.info.shell !== 'web';
  const query = filter.trim().toLowerCase();
  const rows = dictionaries.filter((d) => !query || `${d.name} ${d.lang}`.toLowerCase().includes(query));

  // A row's button goes away when it is used ("Add" becomes "✓ Installed", "Download" becomes Cancel, Cancel becomes
  // "✓ Installed" or Retry): the focus moves to the filter field or to the row's new button, so it never falls back
  // to the page. A finished download moves it only when it was lost (the user may be elsewhere by then).
  const focusFilter = () => filterRef.current?.querySelector<HTMLInputElement>('input')?.focus();
  const focusRowButton = (lang: string, action: 'cancel' | 'retry') =>
    requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>(`[data-lang="${lang}"] [data-action="${action}"]`)?.focus());
  const focusLost = () => {
    const active = document.activeElement;
    return active === null || active === document.body || !active.isConnected || active.matches('[role="dialog"]');
  };

  const add = (d: DictionaryView) => {
    setFailure(null);
    services.settings.update({ spellcheck: { ...settings.spellcheck, languages: [...chosen, d.lang] } }).then(
      () => setAnnouncement(`${d.name} added to your default languages.`),
      (err: unknown) => setFailure(err),
    );
    focusFilter();
  };
  const download = (d: DictionaryView) => {
    setAnnouncement(`Downloading ${d.name}.`);
    startDictionaryDownload(services, d.lang, {
      onDone: () => {
        setAnnouncement(`${d.name} downloaded and added to your default languages.`);
        if (focusLost()) focusFilter();
      },
      onFailed: (message) => {
        setAnnouncement(`Download of ${d.name} failed. ${message}`);
        if (focusLost()) focusRowButton(d.lang, 'retry');
      },
    });
    focusRowButton(d.lang, 'cancel');
  };
  const cancel = (d: DictionaryView) => {
    cancelDictionaryDownload(services, d.lang);
    setAnnouncement(`Download of ${d.name} cancelled.`);
    focusFilter();
  };

  return (
    <Modal isOpen width={600} top={72} className="ge-settings-dialog" onOpenChange={(open) => !open && onClose()}>
      <DialogHeader title="Add a spelling language" />
      <div ref={filterRef} className="ge-settings-dialog__filter">
        <SearchField
          label="Filter languages"
          placeholder="Filter languages"
          variant="filter"
          className="ge-settings-filter"
          value={filter}
          onChange={setFilter}
        />
      </div>
      {failure !== null ? (
        <div className="ge-settings-dialog__failure">
          <RepoNotice notice={noticeFromError(failure, {})} onDismiss={() => setFailure(null)} />
        </div>
      ) : null}
      <ul ref={listRef} aria-label="Spelling languages" className="ge-settings-langs">
        {rows.map((d) => (
          <LanguageRow
            key={d.lang}
            dictionary={d}
            inUse={languageInUse(d.lang, chosen, dictionaries)}
            download={downloads.get(d.lang) ?? null}
            canDownload={canDownload}
            onAdd={() => add(d)}
            onDownload={() => download(d)}
            onCancel={() => cancel(d)}
          />
        ))}
        {rows.length === 0 ? <li className="ge-settings-langs__empty">No language matches “{filter.trim()}”.</li> : null}
      </ul>
      <div role="status" className="ge-visually-hidden">
        {announcement}
      </div>
      <DialogFooter
        start={
          <span className="ge-settings-dialog__note">
            <Icon name="info" size={15} strokeWidth={1.9} />
            <span>
              {canDownload
                ? 'Dictionaries are downloaded once from a pinned list and checked before use. Spelling then works offline.'
                : 'The web app has the built-in languages for now. The desktop app downloads the others.'}
            </span>
          </span>
        }
      >
        <Button size={36} onPress={onClose}>
          Close
        </Button>
      </DialogFooter>
    </Modal>
  );
}

function LanguageRow({
  dictionary: d,
  inUse,
  download,
  canDownload,
  onAdd,
  onDownload,
  onCancel,
}: {
  readonly dictionary: DictionaryView;
  readonly inUse: boolean;
  readonly download: DictionaryDownload | null;
  /** `false` on the web: a language that is not installed says where it is instead of offering a download. */
  readonly canDownload: boolean;
  readonly onAdd: () => void;
  readonly onDownload: () => void;
  readonly onCancel: () => void;
}) {
  const size = sizeLabel(d.bytes);
  const downloading = download?.status === 'downloading';
  const failed = download?.status === 'failed';
  return (
    <li className="ge-settings-langs__row" data-lang={d.lang}>
      <div className="ge-settings-langs__text">
        <div className="ge-settings-langs__name">{d.name}</div>
        <div className="ge-settings-langs__meta">
          <span className="ge-settings-langs__size">{size}</span> · {licenseLabel(d.license)}
        </div>
      </div>
      {downloading ? (
        <>
          <div className="ge-settings-langs__progress">
            <span className="ge-settings-langs__progress-text">
              Downloading…{' '}
              {download.completed !== null ? (
                <>
                  <span className="ge-settings-langs__size">{sizeLabel(download.completed)}</span> of{' '}
                  <span className="ge-settings-langs__size">{sizeLabel(download.total ?? d.bytes)}</span>
                </>
              ) : null}
            </span>
            <ProgressBar
              label={`Downloading ${d.name}`}
              value={Math.round((download.fraction ?? 0) * 100)}
              {...(download.fraction === null ? { isIndeterminate: true } : {})}
            />
          </div>
          <Button size={32} data-action="cancel" hint={`Press to stop downloading ${d.name}`} onPress={onCancel}>
            Cancel
          </Button>
        </>
      ) : failed ? (
        <>
          <span role="alert" className="ge-settings-langs__error">
            <Icon name="alert-circle" size={13} strokeWidth={2} />
            {download.error}
          </span>
          <Button size={32} data-action="retry" hint={`Press to try downloading ${d.name} again`} onPress={onDownload}>
            Retry
          </Button>
        </>
      ) : (
        <>
          {d.installed ? (
            <span className="ge-settings-langs__tag">
              {inUse ? <Icon name="check" size={13} strokeWidth={2.2} /> : null}
              {d.bundled ? 'Built in' : 'Installed'}
              {inUse ? <span className="ge-visually-hidden">, in use</span> : null}
            </span>
          ) : null}
          {d.installed && !inUse ? (
            <Button size={32} hint={`Press to add ${d.name} to your default languages`} onPress={onAdd}>
              Add
            </Button>
          ) : null}
          {!d.installed && !canDownload ? <span className="ge-settings-langs__tag">In the desktop app</span> : null}
          {!d.installed && canDownload ? (
            <Button size={32} hint={`Press to download ${d.name} (${size}) and add it to your default languages`} onPress={onDownload}>
              Download
            </Button>
          ) : null}
        </>
      )}
    </li>
  );
}
