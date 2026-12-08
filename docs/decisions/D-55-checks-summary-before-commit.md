# D-55: A summary of the checks before a commit, blocking only where the repository asks for it

Status: Accepted · Date: 2026-12-08 · Refines: D-33 (checks run on request only), Q-49

## Context

Checks run only when the user asks for them (D-33, FR-CHECK-01), so broken links and leaked keys reach the history
whenever nobody pressed Run checks before committing. Q-49 asked whether a summary before committing should only warn
or block on errors, and answered: warn only, with blocking on `safety/*` errors as a repository setting. Secrets are the
case that matters most: once committed and pushed, a key has to be rotated, not just deleted.

## Decision

- **The commit form checks the pages it is about to commit, in the background.** While the Changes screen is open,
  `ChecksService.checkCommit` checks the pages the commit takes (the staged versions when files are staged, the pages as
  they are with "Commit all N files"), about 400 ms after the changes last changed, with the same rules and settings as
  a run. It stays offline (no links to other websites) and leaves the Problems panel's list alone, so it is not a run in
  the sense of D-33: nothing changes in the status bar or the panel. Files other than pages are not checked.
- **One line above the buttons.** "Checks found 2 broken links and 1 possible secret in the pages you are committing."
  (errors and warnings only; secrets, unresolved conflicts, broken links and spelling are named, the rest counted) with
  "Show problems", which runs "Pages changed on this branch" and opens the Problems panel. No problems: a quiet "Checks
  found no problems in the 3 pages you are committing."
- **Warn only by default.** The commit goes ahead whatever the summary says, and a check that fails does not hold it up.
- **Blocking is a repository setting.** `commit.block` in `.gitedit/checks.json` lists rule keys (ids, prefixes such as
  `safety`, or categories); while a page the commit takes has a problem of one of them, Commit and Commit & push are
  disabled with "Fix 1 possible secret before you commit". Settings > Checks "Stop commits with a possible secret" adds
  `safety` (possible secrets and unresolved conflict markers) or removes the keys that cover them, and leaves other keys
  a repository listed by hand alone. It lives in the repository so a
  team shares it; a cloned repository can only make the app stricter, never send anything anywhere.
- **Commit checks first.** Pressing Commit always checks the files as they are now ("Checking pages…"): a page can
  change without the Changes view noticing (same line counts), and a secret added a moment ago must still stop a
  blocking repository's commit. A check that is cancelled (the form goes away, the files to commit or the repository
  change) stops the commit; one that fails does not.

## Consequences

- A commit shows what the checks would find without a manual run, and teams that want it get a hard stop on secrets.
  The block is not a security boundary: git on the command line, other tools and the AI's tools commit without it, and
  rules can be turned off in the same file. Server-side secret scanning stays the real protection.
- The commit form costs a background check of the committed pages each time the changes change while the screen is
  open; checks are per page and cheap (IMPLEMENTATION 3.13), and the worker runs them off the main thread.
- Staged versions are read through the workspace worker and sent to the checks worker as page texts, so a page staged
  with a secret and cleaned up afterwards (not staged again) is still reported.
- The summary is only in GitEdit.md's commit form: the merge screen's Finish and the AI's commit tools do not show it.
