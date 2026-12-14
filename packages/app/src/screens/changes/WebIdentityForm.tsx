import { useState } from 'react';
import { Button, TextField } from '@gitedit/ui';
import { useServices } from '../../services/context';
import { describeError } from '../../services/errors';

/**
 * The web app's stand-in for `git config user.name / user.email` (a browser has no terminal and no git config file to
 * edit): shown in the commit form while git knows no name or email for this repository. Saved in this browser for
 * every repository that does not set its own (`GitService.saveIdentity`); the form goes away once git knows them.
 */
export function WebIdentityForm({ name: knownName, email: knownEmail }: { readonly name: string | null; readonly email: string | null }) {
  const services = useServices();
  const [name, setName] = useState(knownName ?? '');
  const [email, setEmail] = useState(knownEmail ?? '');
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const save = services.git.saveIdentity;
  const canSave = !saving && name.trim() !== '' && email.trim() !== '' && save !== undefined;

  const submit = () => {
    if (!canSave) return;
    setSaving(true);
    setProblem(null);
    save({ name: name.trim(), email: email.trim() })
      .catch((err: unknown) => setProblem(describeError(err).message))
      .finally(() => setSaving(false));
  };

  const onEnter = (e: { key: string; preventDefault(): void }) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    submit();
  };

  return (
    // Inside the commit form (no nested form): Enter in a field saves instead of committing.
    <div role="group" className="ge-chg-identity" aria-label="Your name and email">
      <p className="ge-chg-commit__note is-warning" role="note">
        Tell git your name and email: it writes them into every commit. They stay in this browser.
      </p>
      <div className="ge-chg-identity__fields">
        <TextField
          label="Name"
          size={32}
          value={name}
          onChange={setName}
          onKeyDown={onEnter}
          isDisabled={saving}
          autoComplete="name"
          placeholder="Maria Keller"
        />
        <TextField
          label="Email"
          size={32}
          type="email"
          value={email}
          onChange={setEmail}
          onKeyDown={onEnter}
          isDisabled={saving}
          autoComplete="email"
          placeholder="maria@example.com"
        />
      </div>
      {problem ? (
        <p className="ge-chg-commit__note is-warning" role="alert">
          {problem}
        </p>
      ) : null}
      <Button variant="secondary" size={32} isDisabled={!canSave} onPress={submit} hint="Press to save your name and email for commits in this browser">
        {saving ? 'Saving…' : 'Save name and email'}
      </Button>
    </div>
  );
}
