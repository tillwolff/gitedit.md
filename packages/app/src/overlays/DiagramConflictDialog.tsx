import { useEffect, useState } from 'react';
import type { DiagramChoice, DiagramChoices, DiagramConflict, DiagramMerge } from '@gitedit/drawio';
import { Button, Checkbox, DialogFooter, DialogHeader, Icon, IconButton, Modal, Spinner, StatusChip, Swatch } from '@gitedit/ui';
import { useServices } from '../services/context';
import { xmlPicture } from '../components/compare/DiagramCompare';
import { diskWords, pageChip, regionName } from '../screens/merge/model';
import '../screens/merge/merge.css';
import '../screens/page/diskConflict.css';
import './DiagramConflictDialog.css';

/** Two versions of an open diagram to choose from (D-38): what {@link DiagramConflictDialog} shows. */
export interface DiagramConflictState {
  readonly merge: DiagramMerge;
  /** The version both were made from (what a kept copy of the user's version is combined against later). */
  readonly base: string;
  /** 1: the user's changes met a change on disk. 2 and up: the version they chose met a newer change on disk. */
  readonly round: number;
  /** The file changed on disk again since: combined in after the choice. */
  readonly changedAgain: boolean;
  /** Tells conflicts apart (a follow-up starts with fresh choices). */
  readonly key: number;
}

/**
 * The Two versions window of the diagram editor (FR-REPO-09, D-38; design board TwoVersionsDiagram): the user's changes
 * not written yet and a change another program made on disk changed the same shapes, connectors or page settings.
 * Everything else of both is combined already (`mergeDiagrams`). Like the page's window (D-37) it says "Yours" and
 * "On disk", names no branch and commits nothing: per overlap the user keeps one of the two (a shape cannot be both),
 * sees both versions of its page drawn side by side and the result below, and "Save result" hands the choices to the
 * editor, which shows the result in draw.io and writes it. Modal and not dismissable; nothing is written until then.
 */
export function DiagramConflictDialog({
  conflict,
  name,
  path,
  onResolve,
}: {
  readonly conflict: DiagramConflictState;
  readonly name: string;
  readonly path: string;
  readonly onResolve: (choices: DiagramChoices) => void;
}) {
  const words = diskWords(conflict.round);
  const { merge } = conflict;
  const all = merge.conflicts;
  const [choices, setChoices] = useState<Readonly<Record<string, DiagramChoice>>>({});
  const [currentId, setCurrentId] = useState(all[0]?.id ?? '');
  const current = all.find((c) => c.id === currentId) ?? all[0];
  if (!current) return null;
  const at = all.indexOf(current);
  const left = all.filter((c) => !choices[c.id]).length;
  const chip = pageChip(all.length, all.length - left, words);
  // One of the two per overlap (a shape cannot be both); ticking the kept one again leaves it undecided.
  const pick = (side: DiagramChoice) =>
    setChoices((c) => {
      const next: Record<string, DiagramChoice> = { ...c };
      if (next[current.id] === side) delete next[current.id];
      else next[current.id] = side;
      return next;
    });
  const sideXml = (side: DiagramChoice) => pageOf(merge, current, Object.fromEntries(all.map((c) => [c.id, side])));
  const again = conflict.round > 1;
  const status = choices[current.id]
    ? { text: `${regionName(words, current.index)} ${words.done} · ${choices[current.id] === 'theirs' ? words.keptTheirs : 'kept yours'}`, tone: 'success' }
    : { text: `${regionName(words, current.index)} needs a decision`, tone: 'danger' };

  return (
    <Modal isOpen isDismissable={false} isKeyboardDismissDisabled width="min(1240px, 100%)" top={40} className="ge-dc ge-ddc">
      <DialogHeader title={again ? 'This diagram changed on disk again' : 'This diagram changed on disk while you were drawing'} hideClose />
      <p className="ge-dc__intro">
        {again ? (
          <>
            While you chose, another program changed <code>{path}</code> again, in shapes of the version you chose. Choose once more which version to keep for
            them.
          </>
        ) : (
          <>
            Another program changed <code>{path}</code> in the same shapes as your last changes. Choose which version to keep for each of them; everything else
            from both versions is already combined.
          </>
        )}{' '}
        This only decides what the file holds: no branch or commit is involved.
      </p>
      <div className="ge-dc__body">
        <header className="ge-mg-head ge-titlebar ge-titlebar--end ge-titlebar--divider">
          <div className="ge-mg-head__title">
            <span className="ge-mg-head__name">{name}</span>
            <span className="ge-mg-head__path">{path}</span>
            <StatusChip tone={chip.tone}>{chip.text}</StatusChip>
          </div>
          <span className="ge-mg-head__count">
            {regionName(words, current.index)} of {all.length}
          </span>
          <IconButton
            size={28}
            appearance="bordered"
            icon="arrow-up"
            iconSize={14}
            label={`Previous ${words.one}`}
            hint={`Press to go to the previous ${words.one}`}
            isDisabled={at === 0}
            onPress={() => setCurrentId(all[at - 1]!.id)}
          />
          <IconButton
            size={28}
            appearance="bordered"
            icon="arrow-down"
            iconSize={14}
            label={`Next ${words.one}`}
            hint={`Press to go to the next ${words.one}`}
            isDisabled={at === all.length - 1}
            onPress={() => setCurrentId(all[at + 1]!.id)}
          />
        </header>
        <div className="ge-mg-panes">
          {(['mine', 'theirs'] as const).map((side) => (
            <section key={side} aria-label={words[side].name} className={`ge-mg-pane ge-mg-pane--${side}`}>
              <div className="ge-mg-pane__bar">
                <Swatch side={side} />
                <span className="ge-mg-pane__label">{words[side].name}</span>
                <span className="ge-grow" />
                <span>{words[side].detail}</span>
              </div>
              <div className="ge-mg-pane__body ge-ddc__pane">
                <div
                  role="group"
                  aria-label={`${regionName(words, current.index)}, ${words[side].version}`}
                  className={`ge-mg-version ge-mg-version--${side} is-${look(choices[current.id], side)}`}
                >
                  <div className="ge-mg-version__head">
                    <Checkbox tone={side} size={15} isSelected={choices[current.id] === side} onChange={() => pick(side)} className="ge-mg-pick">
                      {words[side].use}
                    </Checkbox>
                    <span className="ge-grow" />
                    <span className="ge-mg-version__index">{regionName(words, current.index)}</span>
                  </div>
                  <p className="ge-ddc__what">{whatSide(current, side)}</p>
                </div>
                <Picture xml={sideXml(side)} kind={current.kind} gone={gonePage(current, side)} label={`${words[side].name}: ${itemName(current)}`} />
              </div>
            </section>
          ))}
        </div>
        <section aria-label="Result" className="ge-mg-result">
          <div className="ge-mg-result__bar">
            <span className="ge-mg-result__title">Result</span>
            <span className={`ge-mg-result__status is-${status.tone}`} aria-live="polite">
              {status.text}
            </span>
            <span className="ge-grow" />
            <span>{words.elsewhere}</span>
          </div>
          <div className="ge-mg-result__body ge-ddc__result">
            <ol className="ge-ddc__list" aria-label="Overlaps">
              {all.map((c) => (
                <li key={c.id}>
                  <button
                    type="button"
                    className={`ge-ddc__item${c.id === current.id ? ' is-current' : ''}`}
                    aria-current={c.id === current.id}
                    onClick={() => setCurrentId(c.id)}
                  >
                    {choices[c.id] ? (
                      <Icon name="check" size={13} strokeWidth={2.4} className="ge-mg-success" />
                    ) : (
                      <Icon name="alert-triangle" size={13} strokeWidth={2.2} className="ge-mg-danger" />
                    )}
                    <span className="ge-ddc__item-name">
                      {regionName(words, c.index)} · {itemName(c)}
                      {pageNote(merge, c)}
                    </span>
                    <span className="ge-ddc__item-state">
                      {choices[c.id] === 'theirs' ? words.keptTheirs : choices[c.id] === 'mine' ? 'kept yours' : 'needs a decision'}
                    </span>
                  </button>
                </li>
              ))}
            </ol>
            <Picture xml={pageOf(merge, current, choices)} kind={current.kind} gone={false} label={`Result: ${itemName(current)}`} />
          </div>
        </section>
      </div>
      <DialogFooter
        start={
          conflict.changedAgain ? (
            <span className="ge-dc__note" role="status">
              <Icon name="alert-circle" size={15} strokeWidth={1.9} className="ge-dc__note-icon" />
              The file changed on disk again meanwhile. That change is combined in when you save; if it touches the same shapes, you choose once more.
            </span>
          ) : (
            <span className="ge-dc__note">Saving shows the result in the editor and writes it to the file.</span>
          )
        }
      >
        {left > 0 ? (
          <span className="ge-dc__left">
            Decide {left} more {left === 1 ? words.one : words.many} to save.
          </span>
        ) : null}
        <Button variant="primary" size={36} isDisabled={left > 0} hint="Press to write the result to the file" onPress={() => onResolve(choices)}>
          Save result
        </Button>
      </DialogFooter>
    </Modal>
  );
}

/** The picked version gains its tint and ring, the other one fades (as on the Merge board). */
function look(choice: DiagramChoice | undefined, side: DiagramChoice): 'picked' | 'faded' | 'idle' {
  return choice === side ? 'picked' : choice ? 'faded' : 'idle';
}

/** The overlap's page in the result with `choices` (the whole diagram for a version that is no readable diagram). */
function pageOf(merge: DiagramMerge, c: DiagramConflict, choices: DiagramChoices): string | null {
  return c.kind === 'diagram' ? merge.xml(choices) : merge.pageXml(c.pageId, choices);
}

function gonePage(c: DiagramConflict, side: DiagramChoice): boolean {
  return c.kind === 'page' && c[side] === 'deleted';
}

/** "Shape “API”", "Connector “Build → Staging”", "Settings of page “Overview”", "Page “Deploy”", "The whole diagram". */
export function itemName(c: DiagramConflict): string {
  switch (c.kind) {
    case 'shape':
      return c.label ? `Shape “${c.label}”` : 'A shape without a label';
    case 'connector':
      return c.label ? `Connector “${c.label}”` : 'A connector';
    case 'settings':
      return `Settings of page “${c.pageName}”`;
    case 'page':
      return `Page “${c.label}”`;
    case 'diagram':
      return 'The whole diagram';
  }
}

/** What that side did with the item. */
function whatSide(c: DiagramConflict, side: DiagramChoice): string {
  const yours = side === 'mine';
  if (c[side] === 'deleted') return yours ? `You deleted it: ${itemName(c)}.` : `Deleted on disk: ${itemName(c)}.`;
  if (c.kind === 'diagram') return yours ? 'Your version of the diagram.' : 'The version on disk could not be combined with yours.';
  return yours ? `Your change: ${itemName(c)}.` : `Changed on disk: ${itemName(c)}.`;
}

/** " · on page “Deploy”" when the diagram has more than one page. */
function pageNote(merge: DiagramMerge, c: DiagramConflict): string {
  if (c.kind === 'page' || c.kind === 'diagram' || c.kind === 'settings') return '';
  return new Set(merge.conflicts.map((x) => x.pageId)).size > 1 || merge.conflicts.some((x) => x.kind === 'page') ? ` · on page “${c.pageName}”` : '';
}

/**
 * One version of the overlap's page, drawn by the hidden render instance (light theme; FR-DIO-06). A page with nothing
 * on it says so instead of showing an empty picture (the merged pages are written uncompressed, so it can be told).
 */
function Picture({
  xml,
  kind,
  gone,
  label,
}: {
  readonly xml: string | null;
  readonly kind: DiagramConflict['kind'];
  readonly gone: boolean;
  readonly label: string;
}) {
  const services = useServices();
  const [shown, setShown] = useState<{ readonly xml: string; readonly url: string | null } | null>(null);
  useEffect(() => {
    if (xml === null || gone) return;
    const abort = new AbortController();
    xmlPicture(services, xml, abort.signal).then(
      (url) => setShown({ xml, url }),
      () => {
        if (!abort.signal.aborted) setShown({ xml, url: null });
      },
    );
    return () => abort.abort();
  }, [services, xml, gone]);
  if (gone || xml === null) return <div className="ge-ddc__picture is-empty">This page is deleted in this version.</div>;
  if (kind !== 'diagram' && !/(vertex|edge)="1"/.test(xml))
    return <div className="ge-ddc__picture is-empty">Nothing is drawn on this page in this version.</div>;
  if (shown?.xml !== xml)
    return (
      <div className="ge-ddc__picture is-empty">
        <Spinner size={14} label="Drawing the diagram" />
      </div>
    );
  return shown.url ? (
    <div className="ge-ddc__picture">
      <img src={shown.url} alt={label} />
    </div>
  ) : (
    <div className="ge-ddc__picture is-empty">The diagram could not be drawn here.</div>
  );
}
