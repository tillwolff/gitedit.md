import type { ProcessHandle, ProcessRunner, SpawnOptions } from '@gitedit/platform';
import { filledPassword, gitCredentialInput, gitCredentialQuery, type GitCredential } from '../shared/github-credentials';

/** The variable of the askpass environment that names the registration (`askpassEnv` of `@gitedit/git`). */
export const ASKPASS_TOKEN_VAR = 'GITEDIT_ASKPASS_TOKEN';

/** The askpass registration of one child process ({@link CredentialRunnerOptions.child}). */
export interface ChildAskpass {
  /** Replaces the engine's {@link ASKPASS_TOKEN_VAR} in the child's environment. */
  readonly token: string;
  /** Credentials the host answered this child's prompts with that git's helpers must not keep; filled while it runs. */
  readonly handed: readonly GitCredential[];
  dispose(): void;
}

export interface CredentialRunnerOptions {
  /**
   * A registration of its own for a child whose environment carries an engine's askpass token, so its prompts are
   * known to be this child's; `null` for a child without the askpass bridge.
   */
  child(env: Readonly<Record<string, string | undefined>> | undefined): ChildAskpass | null;
  readonly log?: (message: string, err?: unknown) => void;
}

/** Where `git credential reject` runs: the git program, the folder (its repository's helpers count) and the environment. */
export interface RejectPlace {
  readonly command: string;
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

/** What {@link CredentialRunner.forget} erased. */
export interface Forgotten {
  /** The erase now succeeded: no `git credential fill` or `reject` failed, and the helpers no longer give the password. */
  readonly ok: boolean;
  /**
   * The erase once more when the git children running at the call have ended (one the host handed the password to
   * stores it in the helpers when it ends, one that took it from a helper keeps it again): whether that succeeded too.
   * `null` when no child was running. It waits for those children (a push may take minutes), unless
   * {@link CredentialRunner.settle} runs it at once; it stays pending when the host stops before it ran.
   */
  readonly after: Promise<boolean> | null;
}

/** The host's runner for git children, which also erases the GitHub token from git's credential helpers. */
export interface CredentialRunner extends ProcessRunner {
  /**
   * Erases every credential with this password (a GitHub token the host no longer uses: Sign out, a sign-in with another
   * token, or one a host that ended earlier may have left there) from git's credential helpers: `also` and what the host
   * handed git children with it during this run, in each of `places` and in every folder such a child ran or runs in.
   * Once more when the git children running now have ended ({@link Forgotten.after}). Each erase is checked: only where
   * the helpers still give this password for that credential. Never throws.
   */
  forget(password: string, also: readonly GitCredential[], places: readonly RejectPlace[]): Promise<Forgotten>;
  /**
   * Before the host stops: waits for the children the host handed a credential to (they are being stopped) and their
   * `git credential reject`, runs the ones due later at once (also those that become due meanwhile: a Sign out whose erase
   * ends now), and waits for them, `ms` at most. `true` when every reject
   * of this run has finished and succeeded, and the helpers no longer gave the password after it, so no copy GitEdit.md
   * knows of is left in git's helpers.
   */
  settle(ms: number): Promise<boolean>;
}

/** A helper that hangs on `erase` does not keep the git call it follows waiting longer than this. */
export const REJECT_TIMEOUT_MS = 30_000;

/** Rejects of credentials in one place. */
interface Job {
  readonly place: RejectPlace;
  readonly creds: readonly GitCredential[];
  /**
   * Each credential is rejected only when git's helpers in that place still give its password for it (`git credential
   * fill`). Every reject but the one right after a child the host handed the credential to: by then a helper may hold
   * the user's own credential for that login, and helpers that erase by host and user name, whatever the password
   * (Git Credential Manager, the default of Git for Windows), would erase it.
   */
  readonly checked: boolean;
}

/** A git child with the askpass bridge while it runs. */
interface Live {
  /** Its git program, folder and environment: where git stores what it was handed. */
  readonly place: RejectPlace;
  readonly handed: readonly GitCredential[];
  /** Resolves when it has ended and its own rejects ran. */
  readonly done: Promise<void>;
}

/**
 * The host's process runner for git (FR-REPO-03, IMPLEMENTATION 3.7 "Credentials", NFR-07). git runs its own credential
 * helpers first and asks the askpass only when they have nothing; after a request that succeeded it hands the
 * credential to every helper to keep, also one the askpass answered. That would copy the GitHub token GitEdit.md keeps
 * encrypted into the user's keychain, Git Credential Manager or the plain-text `store` file, where git would keep using
 * it after Sign out. So every child with the askpass bridge gets a registration of its own, and when a child the host
 * handed such a credential to has ended (git has stored it by then), `git credential reject` with the same git, folder
 * and environment erases it from the helpers again before the call reports its end; once more when the children that
 * ran meanwhile have ended (one may have taken the copy from a helper and kept it again). The rejected credential names
 * the user (the login) and the token. Helpers that compare the password on `erase`, like git's `store`, leave the user's
 * own credentials alone, but Git Credential Manager (the default helper of Git for Windows, 2.6 too) erases the entry of
 * that host and user whatever the password. Right after the child, that entry is the token git has just stored; any
 * later reject (the second one, {@link CredentialRunner.forget}) first asks the helpers with `git credential fill` and
 * runs only when they still give the token, so the user's own sign-in for that login stays. git's `reject` exits 0 also
 * when a helper could not erase, so every reject is followed by the same `fill`: a helper that still gives the token
 * counts as a failure (the host keeps its note, `github-handed.ts`). {@link CredentialRunner.forget} erases a token the
 * host stops using, {@link CredentialRunner.settle} waits for all of it before the host stops.
 */
export function createCredentialRunner(base: ProcessRunner, o: CredentialRunnerOptions): CredentialRunner {
  const live = new Set<Live>();
  /** Rejects running now. */
  const pending = new Set<Promise<boolean>>();
  /**
   * Rejects due when the children that ran meanwhile have ended (by jobs), with who waits for their outcome;
   * {@link CredentialRunner.settle} runs them at once.
   */
  const due = new Map<string, { go(): void; readonly waiters: readonly ((ok: boolean) => void)[] }>();
  /** The folders the host handed children a credential in during this run, with what it handed there. */
  const places = new Map<string, { place: RejectPlace; creds: Map<string, GitCredential> }>();
  /** A reject of this run failed or timed out. */
  let failed = false;

  /**
   * Whether git's helpers in `place` give `c`'s password for its protocol, host, path and user name (`git credential
   * fill` without the password); `null` when git could not be asked. Never prompts: no askpass (the empty value also
   * overrides `core.askPass`), no terminal, no Git Credential Manager sign-in window; when the helpers have nothing, git
   * fails instead of asking.
   */
  const holds = async (place: RejectPlace, c: GitCredential): Promise<boolean | null> => {
    const stdin = gitCredentialQuery(c);
    if (stdin === null) return false;
    try {
      const r = await base.run(place.command, ['credential', 'fill'], {
        cwd: place.cwd,
        env: { ...place.env, GIT_ASKPASS: '', SSH_ASKPASS: '', [ASKPASS_TOKEN_VAR]: undefined, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
        stdin,
        timeoutMs: REJECT_TIMEOUT_MS,
      });
      // Not 0: the helpers had nothing for it, and git could not ask.
      return r.exitCode === 0 && filledPassword(new TextDecoder().decode(r.stdout)) === c.password;
    } catch (err) {
      o.log?.("git's credential helpers could not be asked for the GitHub sign-in", err);
      return null;
    }
  };
  /**
   * `git credential reject` for each credential (one per input) in `place`, when `checked` only where the helpers still
   * give it; `false` when one failed. git exits 0 also when a helper could not erase (a `store` file locked by another
   * git: the helper dies, git goes on), so the helpers are asked again afterwards: still giving the token is a failure.
   */
  const reject = async ({ place, creds, checked }: Job): Promise<boolean> => {
    let ok = true;
    const inputs = new Map<string, GitCredential>();
    for (const c of creds) {
      const input = gitCredentialInput(c);
      if (input !== null) inputs.set(input, c);
    }
    for (const [stdin, c] of inputs) {
      if (checked) {
        const held = await holds(place, c);
        if (held === null) ok = false;
        // Another credential for that login (the user's own) or none: a helper that erases by host and user name would erase the user's.
        if (held !== true) continue;
      }
      try {
        const r = await base.run(place.command, ['credential', 'reject'], {
          cwd: place.cwd,
          // The child's own environment (the same helpers and config), without the askpass: erasing never prompts.
          env: { ...place.env, GIT_ASKPASS: undefined, SSH_ASKPASS: undefined, [ASKPASS_TOKEN_VAR]: undefined, GIT_TERMINAL_PROMPT: '0' },
          stdin,
          timeoutMs: REJECT_TIMEOUT_MS,
        });
        if (r.exitCode !== 0) {
          ok = false;
          o.log?.(`git's credential helpers could not forget the GitHub sign-in (exit ${r.exitCode})`, r.stderr.slice(0, 2000));
          continue;
        }
        const stays = await holds(place, c);
        if (stays !== false) {
          ok = false;
          if (stays) o.log?.("git's credential helpers still give the GitHub sign-in after `git credential reject`", r.stderr.slice(0, 2000));
        }
      } catch (err) {
        ok = false;
        o.log?.("git's credential helpers could not forget the GitHub sign-in", err);
      }
    }
    return ok;
  };
  /** Runs `jobs` now, tracked for {@link CredentialRunner.settle}. */
  const erase = (jobs: readonly Job[]): Promise<boolean> => {
    const p = (async () => (await Promise.all(jobs.map(reject))).every(Boolean))();
    pending.add(p);
    void p.then((ok) => {
      pending.delete(p);
      if (!ok) failed = true;
    });
    return p;
  };
  const placeKey = (p: RejectPlace) => `${p.command}\0${p.cwd}`;
  /**
   * Runs `jobs` again, checked, once every child running now and every one of `before` has ended (or at
   * {@link CredentialRunner.settle}); whether that succeeded, `null` when there is none. The same jobs due already wait
   * for these children too, or for fewer: they run once, after this wait, and their waiters hear its outcome.
   */
  const later = (jobs: readonly Job[], before: readonly Promise<void>[] = []): Promise<boolean> | null => {
    const running = [...new Set([...before, ...[...live].map((l) => l.done)])];
    if (running.length === 0 || jobs.length === 0) return null;
    const key = JSON.stringify(jobs.map((j) => [placeKey(j.place), j.creds.map(gitCredentialInput)]));
    return new Promise<boolean>((resolve) => {
      const entry = {
        waiters: [...(due.get(key)?.waiters ?? []), resolve],
        go() {
          if (due.get(key) !== entry) return;
          due.delete(key);
          void erase(jobs.map((j) => ({ ...j, checked: true }))).then((ok) => {
            for (const w of entry.waiters) w(ok);
          });
        },
      };
      due.set(key, entry);
      void Promise.all(running).then(() => entry.go());
    });
  };

  /** The child's options with its own registration, and what to do when it has ended. */
  const start = <T extends Omit<SpawnOptions, 'stdin' | 'maxBuffer'>>(command: string, options: T): { options: T; end(): Promise<void> } => {
    const child = o.child(options.env);
    if (!child) return { options, end: async () => {} };
    let finish!: () => void;
    const place: RejectPlace = { command, cwd: options.cwd, env: options.env };
    const entry: Live = { place, handed: child.handed, done: new Promise<void>((r) => (finish = r)) };
    live.add(entry);
    let ended: Promise<void> | null = null;
    return {
      options: { ...options, env: { ...options.env, [ASKPASS_TOKEN_VAR]: child.token } },
      end: () =>
        (ended ??= (async () => {
          child.dispose();
          live.delete(entry);
          try {
            if (child.handed.length === 0) return;
            const known = places.get(placeKey(place)) ?? { place, creds: new Map<string, GitCredential>() };
            for (const c of child.handed) {
              const input = gitCredentialInput(c);
              if (input !== null) known.creds.set(input, c);
            }
            if (known.creds.size > 0) places.set(placeKey(place), known);
            // Right after the child, unchecked: git has just stored the token there (the askpass answered because the
            // helpers had nothing for that login).
            const jobs = [{ place, creds: child.handed, checked: false }];
            await erase(jobs);
            void later(jobs);
          } finally {
            finish();
          }
        })()),
    };
  };

  return {
    async run(command, args, options) {
      const s = start(command, options);
      try {
        return await base.run(command, args, s.options);
      } finally {
        await s.end();
      }
    },
    spawn(command, args, options) {
      const s = start(command, options);
      let h: ProcessHandle;
      try {
        h = base.spawn(command, args, s.options);
      } catch (err) {
        void s.end();
        throw err;
      }
      const exited = h.exited.finally(() => s.end());
      return {
        get pid() {
          return h.pid;
        },
        write: (data) => h.write(data),
        endInput: () => h.endInput(),
        onStdout: (cb) => h.onStdout(cb),
        onStderr: (cb) => h.onStderr(cb),
        exited,
        kill: () => h.kill(),
      };
    },
    which: (command) => base.which(command),

    async forget(password, also, wanted) {
      const where = new Map(wanted.map((p) => [placeKey(p), p]));
      const handed: GitCredential[] = [];
      for (const [key, known] of places) {
        for (const [input, c] of known.creds) {
          if (c.password !== password) continue;
          handed.push(c);
          where.set(key, known.place);
          known.creds.delete(input);
        }
        if (known.creds.size === 0) places.delete(key);
      }
      // A child running now that was handed it: git stores it in that child's place when it ends.
      for (const l of live) {
        for (const c of l.handed) {
          if (c.password !== password) continue;
          handed.push(c);
          where.set(placeKey(l.place), l.place);
        }
      }
      const creds = [...also, ...handed];
      const jobs = [...where.values()].map((place) => ({ place, creds, checked: true }));
      // The children running at the call: one that ends during this erase has left `live` by then, and its own erase
      // (which `done` waits for) may not take, so the erase after it still has to run.
      const atCall = [...live].map((l) => l.done);
      const ok = await erase(jobs);
      return { ok, after: later(jobs, atCall) };
    },

    async settle(ms) {
      const deadline = Date.now() + ms;
      const within = async (p: Promise<unknown>) => {
        const left = deadline - Date.now();
        if (left <= 0) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([p, new Promise<void>((r) => (timer = setTimeout(r, left)))]);
        clearTimeout(timer);
      };
      // Children the host handed a credential to reject it when they have ended (the host is stopping them).
      await within(Promise.all([...live].filter((l) => l.handed.length > 0).map((l) => l.done)));
      // Until none is left: an erase that ends meanwhile may make another one due (a Sign out's, after the children
      // running at its call), and that one runs now too.
      while ((due.size > 0 || pending.size > 0) && deadline > Date.now()) {
        for (const d of due.values()) d.go();
        await within(Promise.all(pending));
      }
      return !failed && pending.size === 0 && due.size === 0 && ![...live].some((l) => l.handed.length > 0);
    },
  };
}
