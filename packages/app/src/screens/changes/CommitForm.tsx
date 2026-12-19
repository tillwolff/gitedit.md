import { useEffect, useId, useRef, useState } from 'react';
import { isGitEditError, type TaskProgress } from '@gitedit/platform';
import { Button, Checkbox, Icon, IconButton, Spinner } from '@gitedit/ui';
import { useObservable, useQuery, useServices } from '../../services/context';
import { describeError, IDENTITY_COMMANDS, type ErrorGuide } from '../../services/errors';
import type { ChangesView, CommitOutcomeView } from '../../services/types';
import { navigate, setOverlay } from '../../router';
import {
  commitAiNames,
  commitCheckRequest,
  commitChecksSummary,
  commitLabel,
  commitMeta,
  commitScope,
  identityNote,
  notRunNotes,
  withAssistedBy,
} from './model';
import { operationNoun } from '../merge/model';
import { useCommitChecks, type CommitChecksState } from './useCommitChecks';
import { setProblemsPanelOpen, startChecks } from '../../checks/panel/actions';
import { useProblemsPanelStore } from '../../checks/panel/store';
import { DesktopInviteTrigger } from '../../web/DesktopInvite';
import { WebIdentityForm } from './WebIdentityForm';
import '../../ai/ai.css';

/**
 * The commit form (Changes.md §2.1 d; FR-GIT-02, FR-GIT-03, FR-GIT-05, FR-GIT-12, FR-GIT-15): message (prefilled from
 * the commit template), "Add Signed-off-by", the identity/hook line, "Commit N files" and "Commit & push".
 *
 * When the commit holds changes still marked as an AI's (FR-AI-27), "Add Assisted-by: GitEdit.md" names each AI
 * (FR-AI-45, D-59), checked as Settings > AI "Note AI help in commits" says; the trailers go into the message at commit.
 *
 * Nothing staged: "Commit all N files" stages every unstaged change and commits it. The commit writes the open pages'
 * pending edits first (D-36), so it contains what the user sees.
 * States: disabled with nothing to commit or an empty message; running (progress from the task, hooks included);
 * committed (sha, files, pushed, hook output); hook failure with the hook's output; lock held by another tool;
 * nothing to commit; protected branch ("Start a change"); missing identity (in the web app, Name and Email fields that
 * save them in the browser); operation in progress.
 *
 * Above the buttons, the summary before a commit (F32, Q-49, D-55): the pages the commit takes are checked in the
 * background ("2 broken links and 1 possible secret in the pages you are committing", Show problems). It only warns,
 * unless the repository's `checks.json` lists rules in `commit.block` (Settings → Checks "Stop commits with a possible
 * secret"): their problems disable Commit. Commit checks the files as they are now first ("Checking pages…").
 */
export function CommitForm({ changes }: { readonly changes: ChangesView | null }) {
  const services = useServices();
  const fieldId = useId();
  const git = useObservable(services.git.state);
  const mergeSession = useObservable(services.merge.session);
  // Read again when git learns the user's name or email (set in a terminal, read on focus or Refresh).
  const ctx = useQuery(() => services.git.commitContext(), [changes, git?.identity.name, git?.identity.email]);
  const c = ctx.status === 'ready' ? ctx.value : null;
  const [message, setMessage] = useState<string | null>(null);
  const [signoff, setSignoff] = useState<boolean | null>(null);
  const [assisted, setAssisted] = useState<boolean | null>(null);
  const settings = useObservable(services.settings.value);
  const marks = useObservable(services.pages.changeMarks);
  const [run, setRun] = useState<
    | { readonly kind: 'idle' }
    | { readonly kind: 'running'; readonly push: boolean; readonly progress: TaskProgress | null }
    | { readonly kind: 'done'; readonly outcome: CommitOutcomeView }
    | { readonly kind: 'failed'; readonly guide: ErrorGuide; readonly output: string | null; readonly hook: string | null; readonly push: boolean }
  >({ kind: 'idle' });

  // Suggest (FR-AI-31, AiCommitSuggest board): AI writes the message from the changes about to be committed; shown
  // while the chat may read this repository and is ready (provider and key set).
  const availability = useObservable(services.ai.availability);
  const isWeb = services.app.info.shell === 'web';
  const [suggesting, setSuggesting] = useState(false);
  const [suggestFailure, setSuggestFailure] = useState<string | null>(null);
  const suggestAbort = useRef<AbortController | null>(null);
  useEffect(() => () => suggestAbort.current?.abort(), []);

  const template = c?.suggestedMessage ?? '';
  const msg = message ?? template;
  // While the user is in the message, a new template (staging changes it) must not replace the text and the
  // selection under them: on focus an untouched message takes the template as its own text, "Use template" offers a
  // newer one, and leaving the message as it was follows the template again.
  const pinned = useRef<string | null>(null);
  const sign = signoff ?? c?.signoffDefault ?? false;
  // Nothing staged: the commit stages and commits every unstaged change ("Commit all N files"), and the edits that
  // overlapped a pull once they are sorted out.
  const { staged, unstaged, all } = commitScope(changes, git?.operation);
  const aiNames = commitAiNames(changes, git?.operation, marks);
  const addAssisted = aiNames.length > 0 && (assisted ?? settings.ai.assistedBy);
  const running = run.kind === 'running';
  const blocked = git?.operation !== null && git?.operation !== undefined;
  const checks = useCommitChecks(commitCheckRequest(changes, git?.operation), changes);
  // A blocking result stays in force while the same files are checked again (Commit checks them anyway).
  const shownChecks = checks.state.status === 'done' ? checks.state.view : checks.state.status === 'checking' ? checks.state.previous : null;
  const stoppedByChecks = (shownChecks?.blocking.length ?? 0) > 0;
  const canCommit = (staged > 0 || all) && msg.trim() !== '' && !running && !blocked && !stoppedByChecks;

  const commit = (push: boolean) => {
    if (!canCommit) return;
    const repoId = services.repositories.current.get()?.id ?? null;
    setRun({ kind: 'running', push, progress: { phase: 'checks' } });
    // The files as they are now (a page can change without a new Changes view): problems of the rules the repository
    // blocks on stop the commit here. A check that was cancelled (the form went away, the files to commit or the
    // repository changed) stops it too; one that failed does not (the summary only warns, D-55).
    void checks.checkNow().then((outcome) => {
      const stop =
        outcome.kind === 'cancelled' || (outcome.kind === 'done' && outcome.view.blocking.length > 0) || services.repositories.current.get()?.id !== repoId;
      if (stop) setRun((r) => (r.kind === 'running' && r.progress?.phase === 'checks' ? { kind: 'idle' } : r));
      else startCommit(push);
    });
  };

  const startCommit = (push: boolean) => {
    const text = addAssisted ? withAssistedBy(msg, aiNames) : msg;
    const task = services.git.commit({ message: text, signoff: sign, ...(push ? { push: true } : {}), ...(all ? { all: true } : {}) });
    setRun({ kind: 'running', push, progress: task.progress.get() });
    const off = task.progress.subscribe((p) => setRun((r) => (r.kind === 'running' ? { ...r, progress: p } : r)));
    task.result.then(
      (outcome) => {
        off();
        setRun({ kind: 'done', outcome });
        setMessage(null);
        setAssisted(null);
      },
      (err: unknown) => {
        off();
        const details = isGitEditError(err) ? err.details : undefined;
        const output = typeof details?.['output'] === 'string' ? details['output'] : null;
        const hook = typeof details?.['hook'] === 'string' ? details['hook'] : null;
        setRun({ kind: 'failed', guide: describeError(err), output, hook, push });
      },
    );
  };

  const progressText = (p: TaskProgress | null, push: boolean) => {
    const phase = p?.phase ?? '';
    if (phase === 'checks') return 'Checking pages…';
    if (phase.startsWith('hook:')) return `Running the ${phase.slice(5)} hook…`;
    if (phase === 'stage') return 'Staging all changes…';
    if (/push/i.test(phase) || /push/i.test(p?.message ?? '')) return 'Pushing…';
    return push ? 'Committing and pushing…' : 'Committing…';
  };

  const canSuggest = availability.chat === 'ready' && (staged > 0 || unstaged > 0) && !running;
  const suggest = () => {
    if (!canSuggest || suggesting) return;
    const controller = new AbortController();
    suggestAbort.current = controller;
    setSuggesting(true);
    setSuggestFailure(null);
    if (run.kind === 'done') setRun({ kind: 'idle' });
    // A suggestion that is stopped or fails gives the message back as it was, not the part written so far.
    const before = message;
    services.ai
      .suggestCommitMessage({ signal: controller.signal, onText: (text) => setMessage(text) })
      .then((text) => setMessage(text))
      .catch((err: unknown) => {
        setMessage(before);
        if (!(isGitEditError(err) && err.code === 'CANCELLED')) setSuggestFailure(describeError(err).message);
      })
      .finally(() => {
        if (suggestAbort.current === controller) suggestAbort.current = null;
        setSuggesting(false);
      });
  };
  const suggestFrom = staged > 0 ? `${staged} staged ${staged === 1 ? 'file' : 'files'}` : `${unstaged} changed ${unstaged === 1 ? 'file' : 'files'}`;

  const meta = c ? commitMeta(c) : null;
  const notRun = c ? notRunNotes(c) : [];
  // Only hooks that printed something: a hook that passed silently has nothing to show.
  const hookOutput = run.kind === 'done' ? run.outcome.hookOutput.filter((h) => h.output.trim() !== '') : [];
  return (
    <form aria-label="Commit" className="ge-chg-commit" onSubmit={(e) => (e.preventDefault(), commit(false))}>
      <div className="ge-chg-commit__field">
        <span className="ge-chg-commit__caption">
          <label htmlFor={fieldId}>Commit message</label>
          <span className="ge-grow" />
          {suggesting ? (
            <span className="ge-commit-suggest" role="status">
              <Spinner size={12} label="Writing a commit message" />
              Writing…
              <Button size={24} className="ge-chg-commit__suggest" hint="Press to stop writing the message" onPress={() => suggestAbort.current?.abort()}>
                Stop
              </Button>
            </span>
          ) : canSuggest && template && msg !== template && !running ? (
            // Next to "Use template" the 280px panel has room for the icon only.
            <IconButton
              icon="chat"
              size={24}
              iconSize={12}
              appearance="outlined"
              label="Suggest"
              hint={`Press to let AI write a message from the changes you are about to commit. The changes are sent to ${availability.providerName}.`}
              onPress={suggest}
              data-testid="commit-suggest"
            />
          ) : isWeb && (staged > 0 || unstaged > 0) && !running ? (
            // The web app has no AI: "Suggest" shows where suggested messages are (WebDesktopInvite `commit`).
            <DesktopInviteTrigger feature="commit">
              {(open) => (
                <Button
                  size={24}
                  icon="chat"
                  iconSize={12}
                  className="ge-chg-commit__suggest"
                  hint="Press to see where AI suggests commit messages"
                  onPress={open}
                >
                  Suggest
                </Button>
              )}
            </DesktopInviteTrigger>
          ) : canSuggest ? (
            <Button
              size={24}
              icon="chat"
              iconSize={12}
              className="ge-chg-commit__suggest"
              hint={`Press to let AI write a message from the changes you are about to commit. The changes are sent to ${availability.providerName}.`}
              onPress={suggest}
              data-testid="commit-suggest"
            >
              Suggest
            </Button>
          ) : null}
          {template && msg !== template && !running && !suggesting ? (
            <Button
              variant="ghost"
              size={24}
              hint="Press to use the commit message template"
              onPress={() => setMessage(null)}
              className="ge-chg-commit__template"
            >
              Use template
            </Button>
          ) : null}
        </span>
        <textarea
          id={fieldId}
          rows={3}
          value={msg}
          placeholder={template || 'Describe what you changed'}
          disabled={running}
          readOnly={suggesting}
          aria-busy={suggesting || undefined}
          onFocus={() => {
            if (message !== null) return;
            pinned.current = template;
            setMessage(template);
          }}
          onBlur={(e) => {
            // The field's text, not `message`: a blur right after the focus comes before that render.
            if (pinned.current !== null && e.currentTarget.value === pinned.current) setMessage(null);
            pinned.current = null;
          }}
          onChange={(e) => {
            setMessage(e.target.value);
            // A new message clears the last commit's result.
            if (run.kind === 'done') setRun({ kind: 'idle' });
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              commit(false);
            }
          }}
        />
        {suggesting ? (
          <p className="ge-commit-suggest__note">
            From the {suggestFrom}
            {template ? (
              <>
                , following the template <span className="ge-mono">{template.split('\n')[0]}</span>
              </>
            ) : null}
            . Edit it before you commit.
          </p>
        ) : null}
        {suggestFailure ? (
          <p className="ge-chg-commit__note is-warning" role="alert">
            {suggestFailure}
          </p>
        ) : null}
      </div>
      <Checkbox isSelected={sign} onChange={setSignoff} isDisabled={running}>
        Add Signed-off-by
      </Checkbox>
      {aiNames.length > 0 ? (
        <Checkbox isSelected={addAssisted} onChange={setAssisted} isDisabled={running}>
          Add Assisted-by: {aiNames.join(', ')}
        </Checkbox>
      ) : null}
      {c && identityNote(c) && isWeb && services.git.saveIdentity ? (
        // The web app: no terminal to set them in; fields here instead (kept in the browser).
        <WebIdentityForm name={c.authorName} email={c.authorEmail} />
      ) : c && identityNote(c) ? (
        <p className="ge-chg-commit__note is-warning" role="note">
          {identityNote(c)}
        </p>
      ) : meta ? (
        <p className="ge-chg-commit__meta">{meta}</p>
      ) : null}
      {notRun.length > 0 ? (
        // A local folder in the web app: the commit goes ahead without the repository's hooks or signing (D-61).
        // One sentence per line, as on the Changes board (notRun="both").
        <p className="ge-chg-commit__note ge-chg-commit__not-run" role="note">
          <Icon name="info" size={13} strokeWidth={1.9} />
          <span className="ge-chg-commit__not-run-lines">
            {notRun.map((sentence) => (
              <span key={sentence}>{sentence}</span>
            ))}
          </span>
        </p>
      ) : null}
      {c?.protectedBranch ? (
        <div className="ge-chg-commit__note is-warning" role="note">
          {git?.branch ?? 'This branch'} is protected. Start a change on a new branch instead.
          <Button variant="link" size={24} hint="Press to start a new branch for this change" onPress={() => setOverlay('branch-picker', { create: '1' })}>
            Start a change
          </Button>
        </div>
      ) : null}
      {blocked && git?.operation ? (
        <div className="ge-chg-commit__note is-warning" role="note">
          A {operationNoun(git.operation)} is in progress. Finish it before you commit.
          {/* The Merge screen resolves merges and pulls stopped at conflicts, also those another tool started (FR-GIT-14). */}
          {mergeSession ? (
            <Button variant="link" size={24} hint={`Press to open the ${operationNoun(git.operation)}`} onPress={() => navigate({ screen: 'merge' })}>
              Open {operationNoun(git.operation)}
            </Button>
          ) : null}
        </div>
      ) : git?.locked && run.kind !== 'failed' ? (
        <p className="ge-chg-commit__note is-warning" role="note">
          Another tool is using git right now. Committing waits until it is done.
        </p>
      ) : null}
      {run.kind === 'failed' ? (
        <div className={`ge-chg-commit__result is-${run.guide.severity}`} role="alert" data-testid="commit-error">
          <strong>{run.hook && run.guide.code === 'HOOK_FAILED' ? `The ${run.hook} hook stopped the commit` : run.guide.title}</strong>
          <span>{run.guide.message}</span>
          {run.output ? <pre className="ge-chg-commit__output">{run.output}</pre> : null}
          <span className="ge-chg-commit__actions">
            {run.guide.code !== 'NOTHING_TO_COMMIT' ? (
              <Button variant="link" size={24} hint="Press to try the commit again" onPress={() => commit(run.push)} isDisabled={!canCommit}>
                Retry
              </Button>
            ) : null}
            {run.output ? (
              <Button variant="link" size={24} hint="Press to copy the hook output" onPress={() => void services.system.copyText(run.output ?? '')}>
                Copy output
              </Button>
            ) : null}
            {run.guide.actions.map(({ id, label, commands }) =>
              id === 'copy-commands' && commands !== undefined ? (
                <Button
                  key={commands}
                  variant="link"
                  size={24}
                  hint={
                    commands === IDENTITY_COMMANDS
                      ? 'Press to copy the commands that set your name and email in git'
                      : 'Press to copy the command for a terminal'
                  }
                  onPress={() => void services.system.copyText(commands)}
                >
                  {label}
                </Button>
              ) : null,
            )}
            <Button variant="link" size={24} hint="Press to dismiss this message" onPress={() => setRun({ kind: 'idle' })}>
              Dismiss
            </Button>
          </span>
        </div>
      ) : null}
      {run.kind === 'done' ? (
        <div className="ge-chg-commit__result is-success" role="status" data-testid="commit-done">
          {run.outcome.markedResolved ? (
            // The overlapping files were sorted out to the version already committed: no commit was needed. Commit & push
            // still pushed the commits waiting on the branch (a failed push is a notification of its own).
            <>
              <strong>
                Marked {run.outcome.markedResolved} {run.outcome.markedResolved === 1 ? 'file' : 'files'} resolved
                {run.outcome.pushed ? ' and pushed' : ''}
              </strong>
              <span>
                {run.outcome.markedResolved === 1 ? 'It matches' : 'They match'} the last commit, so there was nothing to commit.
                {run.outcome.pushed ? ' Your earlier commits are on the remote now.' : ''}
              </span>
            </>
          ) : (
            <>
              <strong>
                Committed {run.outcome.shortSha}
                {run.outcome.pushed ? ' and pushed' : ''}
              </strong>
              <span>
                {run.outcome.files} {run.outcome.files === 1 ? 'file' : 'files'}
                {run.outcome.branch ? ` on ${run.outcome.branch}` : ''}
              </span>
            </>
          )}
          {hookOutput.length > 0 ? (
            <details className="ge-chg-commit__hooks">
              <summary>Hook output</summary>
              {hookOutput.map((h) => (
                <pre key={h.name} className="ge-chg-commit__output">
                  {h.name}: {h.output}
                </pre>
              ))}
            </details>
          ) : null}
        </div>
      ) : null}
      {run.kind !== 'done' ? <CommitChecksNote state={checks.state} /> : null}
      <div className="ge-chg-commit__buttons">
        <Button
          type="submit"
          variant="primary"
          size={36}
          grow
          isDisabled={!canCommit}
          {...(all ? { hint: 'Press to stage and commit all unstaged changes' as const } : {})}
        >
          {running && !run.push ? (
            <>
              <Spinner size={13} label={progressText(run.progress, false)} /> {progressText(run.progress, false)}
            </>
          ) : (
            commitLabel(staged, unstaged)
          )}
        </Button>
        <Button
          size={36}
          isDisabled={!canCommit}
          hint={
            c?.upstreamDeleted
              ? all
                ? 'Press to stage and commit all unstaged changes; this branch was deleted on the remote, so it is not pushed'
                : 'Press to commit; this branch was deleted on the remote, so it is not pushed'
              : all
                ? c && !c.hasUpstream
                  ? 'Press to stage and commit all unstaged changes, then publish this branch'
                  : 'Press to stage and commit all unstaged changes, then push'
                : c && !c.hasUpstream
                  ? 'Press to commit and publish this branch to the remote'
                  : 'Press to commit and push to the remote'
          }
          onPress={() => commit(true)}
        >
          {running && run.push ? progressText(run.progress, true) : 'Commit & push'}
        </Button>
      </div>
    </form>
  );
}

/**
 * The summary before a commit (F32, D-55) under the form's notes: "Checking…" during the first check, then one line
 * (nothing when the commit takes no page). While the files are checked again the last result stays.
 */
function CommitChecksNote({ state }: { readonly state: CommitChecksState }) {
  const services = useServices();
  const view = state.status === 'done' ? state.view : state.status === 'checking' ? state.previous : null;
  if (state.status === 'failed')
    return (
      <p className="ge-chg-commit__meta" role="status" data-testid="commit-checks">
        The pages could not be checked before the commit. {state.message}
      </p>
    );
  if (!view) {
    if (state.status !== 'checking') return null;
    return (
      <p className="ge-chg-commit__meta ge-chg-commit__checking" role="status" data-testid="commit-checks">
        <Spinner size={11} label="Checking the pages you are committing" />
        Checking the pages you are committing…
      </p>
    );
  }
  if (view.pages === 0) return null;
  const pages = view.pages === 1 ? 'the page' : 'the pages';
  const show = (
    <Button
      variant="link"
      size={24}
      hint="Press to check the pages changed on this branch and show their problems"
      onPress={() => {
        // The panel lists every page (not only the one on screen) and its Run checks button repeats this scope.
        const panel = useProblemsPanelStore.getState();
        panel.setScope('all');
        panel.setRunScope('branch');
        startChecks(services, { kind: 'branch' });
        setProblemsPanelOpen(services, true, { focus: true });
      }}
    >
      Show problems
    </Button>
  );
  if (view.blocking.length > 0)
    return (
      <div className="ge-chg-commit__result is-error" role="alert" data-testid="commit-checks-blocked">
        <strong>Fix {commitChecksSummary(view.blocking)} before you commit</strong>
        <span>The checks settings of this repository stop commits with this kind of problem.</span>
        <span className="ge-chg-commit__actions">{show}</span>
      </div>
    );
  if (view.problems.length === 0)
    return (
      <p className="ge-chg-commit__meta" role="status" data-testid="commit-checks">
        Checks found no problems in {view.pages === 1 ? pages : `the ${view.pages} pages`} you are committing.
      </p>
    );
  return (
    <div className="ge-chg-commit__note is-warning" role="status" data-testid="commit-checks">
      Checks found {commitChecksSummary(view.problems)} in {pages} you are committing.
      {show}
    </div>
  );
}
