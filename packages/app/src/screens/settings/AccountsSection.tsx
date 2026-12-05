import { useState } from 'react';
import { Button } from '@gitedit/ui';
import { GitHubSignInDialog } from '../../dialogs/repo/GitHubSignInDialog';
import { useObservable, useServices } from '../../services/context';
import type { GitHubAccountState } from '../../services/types';
import { SettingRow, SettingsSectionFrame } from './rows';

/**
 * Accounts (Settings board; FR-REPO-03): the GitHub sign-in (`accounts.github`). "Sign in to GitHub" opens the same
 * dialog as Welcome (browser sign-in when available, else a personal access token); signed in, "Sign out…" opens it
 * with the account and Sign out.
 */
export function AccountsSection() {
  const services = useServices();
  const github = useObservable(services.accounts.github);
  const [open, setOpen] = useState(false);
  return (
    <SettingsSectionFrame
      id="accounts"
      title="Accounts"
      lead="Sign-ins are kept in the system keychain, never in a repository. On this computer, for every repository."
    >
      <SettingRow
        title="GitHub"
        description={githubDescription(github)}
        control={
          github.status === 'signed-in' ? (
            <Button size={32} aria-haspopup="dialog" hint="Press to see the GitHub account or sign out" onPress={() => setOpen(true)}>
              Sign out…
            </Button>
          ) : (
            <Button size={32} variant="primary" aria-haspopup="dialog" hint="Press to sign in to GitHub" onPress={() => setOpen(true)}>
              Sign in to GitHub
            </Button>
          )
        }
      />
      {open ? <GitHubSignInDialog onClose={() => setOpen(false)} /> : null}
    </SettingsSectionFrame>
  );
}

function githubDescription(state: GitHubAccountState): string {
  switch (state.status) {
    case 'signed-in':
      return `Signed in as ${state.login}. GitEdit uses this account to push and to open pull requests.`;
    case 'signing-in':
      return 'Signing in… Finish in the sign-in dialog.';
    case 'unavailable':
      return `Not signed in. ${state.reason}`;
    default:
      return 'Not signed in. Sign in to push and open pull requests without typing a password.';
  }
}
