import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button, DialogFooter, DialogHeader, IconButton, Modal, TextField } from '@gitedit/ui';
import { RepoNotice, noticeFromError } from '../../dialogs/repo/RepoNotice';
import { useObservable, useServices } from '../../services/context';
import { plural } from '../../services/format';
import { wordProblem } from './model';
import { Code } from './rows';

/**
 * "My dictionary" (Settings board, Spelling → "Edit words…"; FR-CHECK-15): the personal words (`checks.personalWords`,
 * this computer only, every language and repository) with remove buttons, and "Add a word". A word is one word without
 * spaces that is not listed yet (exact spelling: `Kubernetes` and `kubernetes` are different words). Every change is
 * saved at once (`checks.setPersonalWords`).
 */
export function PersonalWordsDialog({ onClose }: { readonly onClose: () => void }) {
  const services = useServices();
  const words = useObservable(services.checks.personalWords);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<unknown>(null);
  const [announcement, setAnnouncement] = useState('');
  const formRef = useRef<HTMLFormElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  // After a removal the focus goes to the remove button now at the same place (else the field), once the list shows it.
  const focusAfterRemove = useRef<{ readonly index: number; readonly from: readonly string[] } | null>(null);
  const problem = wordProblem(text, words);
  const candidate = text.trim();

  useEffect(() => {
    const pending = focusAfterRemove.current;
    if (pending === null || pending.from === words) return;
    focusAfterRemove.current = null;
    const buttons = Array.from(listRef.current?.querySelectorAll<HTMLElement>('button') ?? []);
    (buttons[Math.min(pending.index, buttons.length - 1)] ?? formRef.current?.querySelector<HTMLElement>('input'))?.focus();
  }, [words]);

  const save = async (next: readonly string[], done: () => void) => {
    setBusy(true);
    setFailure(null);
    try {
      await services.checks.setPersonalWords(next);
      done();
    } catch (err) {
      focusAfterRemove.current = null;
      setFailure(err);
    } finally {
      setBusy(false);
    }
  };

  const add = (e?: FormEvent) => {
    e?.preventDefault();
    if (problem !== null || busy) return;
    const word = candidate;
    void save([...words, word], () => {
      setText('');
      setAnnouncement(`“${word}” added.`);
    });
  };
  const remove = (word: string, index: number) => {
    if (busy) return;
    focusAfterRemove.current = { index, from: words };
    void save(
      words.filter((w) => w !== word),
      () => setAnnouncement(`“${word}” removed.`),
    );
  };

  const message =
    problem === 'spaces' ? 'Enter one word, without spaces.' : problem === 'duplicate' ? `“${candidate}” is already in your dictionary.` : undefined;

  return (
    <Modal isOpen width={500} top={96} className="ge-settings-dialog" onOpenChange={(open) => !open && onClose()}>
      <DialogHeader title="My dictionary" />
      <div className="ge-settings-dialog__body">
        <p className="ge-settings-dialog__lead">
          Words here count as correct in every language and every repository, on this computer only. Words for everyone working in a repository go in its{' '}
          <Code>.gitedit/dictionary.txt</Code>.
        </p>
        <form ref={formRef} className="ge-settings-words__add" onSubmit={add}>
          <TextField
            aria-label="Word to add"
            placeholder="Add a word"
            size={32}
            autoFocus
            className="ge-settings-words__field"
            value={text}
            onChange={(v) => {
              setText(v);
              setFailure(null);
            }}
            isInvalid={message !== undefined}
            errorMessage={message}
            autoComplete="off"
            spellCheck="false"
          />
          <Button type="submit" size={32} variant="primary" isDisabled={problem !== null || busy} hint="Press to add the word to your dictionary">
            Add word
          </Button>
        </form>
        {failure !== null ? <RepoNotice notice={noticeFromError(failure, {})} onDismiss={() => setFailure(null)} /> : null}
        <ul ref={listRef} aria-label="Words in my dictionary" className="ge-settings-words">
          {words.map((w, i) => (
            <li key={w} className="ge-settings-words__row">
              <span className="ge-settings-words__word">{w}</span>
              <IconButton
                icon="x"
                size={24}
                iconSize={12}
                strokeWidth={2.2}
                label={`Remove ${w}`}
                hint={`Press to remove “${w}” from your dictionary`}
                onPress={() => remove(w, i)}
              />
            </li>
          ))}
          {words.length === 0 ? <li className="ge-settings-words__empty">No words yet. Words you add while checking spelling show up here.</li> : null}
        </ul>
        <div role="status" className="ge-visually-hidden">
          {announcement}
        </div>
      </div>
      <DialogFooter start={<span className="ge-settings-count">{plural(words.length, 'word')}</span>}>
        <Button size={36} onPress={onClose}>
          Close
        </Button>
      </DialogFooter>
    </Modal>
  );
}
