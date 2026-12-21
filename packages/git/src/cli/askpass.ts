/**
 * The GitEdit askpass bridge (FR-REPO-03 SSH/credential-helper part).
 *
 * How it fits together:
 * 1. git always runs its own credential helper chain first (GCM, osxkeychain, libsecret, `credential.helper`).
 *    `GIT_TERMINAL_PROMPT=0` stays set, so git never waits on a terminal.
 * 2. Only when the helpers have nothing does git (or OpenSSH) run `GIT_ASKPASS` / `SSH_ASKPASS` with the prompt as
 *    its single argument and read the answer from stdout. Both point to the launcher from {@link askpassLauncherScript}
 *    (a POSIX `sh` script; Git for Windows runs it through its bundled `sh` like VS Code's `askpass.sh`).
 * 3. The launcher runs {@link ASKPASS_CLIENT_SOURCE} with the app's Node runtime (`ELECTRON_RUN_AS_NODE=1`). The client
 *    connects to the host's local socket / named pipe (`GITEDIT_ASKPASS_PIPE`), sends `{ token, prompt }` and prints
 *    the answer, or exits 1 (= refused; git then fails with `AUTH_REQUIRED` / `AUTH_FAILED`).
 * 4. The host (platform-node / desktop) owns the socket server; per line it calls {@link handleAskpassRequest}, which
 *    checks the per-session token, parses the prompt ({@link parseAskpassPrompt}) and asks the UI through
 *    {@link AskpassCallbacks} (in-app dialogs over IPC). Host keys are never accepted automatically; passphrases and
 *    passwords are never stored by this module.
 *
 * Without the bridge (no `env` from {@link askpassEnv}), git's helpers still work and a missing credential fails fast
 * with `AUTH_REQUIRED` ("terminal prompts disabled").
 */

export type AskpassRequest =
  | { readonly kind: 'username'; readonly url: string; readonly protocol: string; readonly host: string; readonly prompt: string }
  | { readonly kind: 'password'; readonly url: string; readonly protocol: string; readonly host: string; readonly username?: string; readonly prompt: string }
  | { readonly kind: 'passphrase'; readonly keyPath: string; readonly prompt: string }
  | { readonly kind: 'host-key'; readonly host: string; readonly keyType?: string; readonly fingerprint?: string; readonly prompt: string }
  | { readonly kind: 'ssh-password'; readonly user: string; readonly host: string; readonly prompt: string }
  | { readonly kind: 'unknown'; readonly prompt: string };

/** Callbacks the host implements (in-app dialogs). Return `null` / `false` to refuse. */
export interface AskpassCallbacks {
  /** HTTPS username or password (git's `Username for '…'` / `Password for '…'`); also SSH password logins. */
  onCredentialRequest?(r: {
    field: 'username' | 'password';
    protocol: string;
    host: string;
    url: string;
    username?: string;
    prompt: string;
  }): Promise<string | null>;
  /** SSH host key confirmation. Only an explicit `true` answers "yes". */
  onHostKey?(r: { host: string; keyType?: string; fingerprint?: string; prompt: string }): Promise<boolean>;
  /** SSH key passphrase. */
  onPassphrase?(r: { keyPath: string; prompt: string }): Promise<string | null>;
  /** Any other prompt (shown verbatim). */
  onOther?(r: { prompt: string }): Promise<string | null>;
}

function splitUrl(url: string): { protocol: string; host: string; username?: string } {
  const m = /^([a-z][a-z0-9+.-]*):\/\/(?:([^@/]*)@)?([^/]*)/i.exec(url);
  if (!m) return { protocol: '', host: url };
  return { protocol: m[1]!.toLowerCase(), host: m[3]!.toLowerCase(), ...(m[2] ? { username: decodeURIComponent(m[2]) } : {}) };
}

const PASSPHRASE = 'Enter passphrase for ';
const FINGERPRINT = ' key fingerprint is ';
const isSpace = (c: string) => /\s/.test(c);
const isLineBreak = (c: string) => c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029';

/**
 * OpenSSH's `Enter passphrase for key '/home/u/.ssh/id_ed25519': ` → the key path. Same result as
 * `/Enter passphrase for (?:key )?'?([^':]+?)'?:\s*$/` (group 1), as a linear scan: that regex rescans the rest of
 * the prompt from every `Enter passphrase for ` (#196, CodeQL js/polynomial-redos).
 */
function passphraseKeyPath(prompt: string): string | null {
  // The only `:` is the final one, followed by whitespace only; an optional `'` sits right before it.
  const colon = prompt.lastIndexOf(':');
  if (colon === -1 || !/^\s*$/.test(prompt.slice(colon + 1))) return null;
  const end = prompt[colon - 1] === "'" ? colon - 1 : colon;
  // The path holds no `'` or `:`, so it starts after the last one before `end`.
  const stop = Math.max(prompt.lastIndexOf("'", end - 1), prompt.lastIndexOf(':', end - 1));
  if (stop + 1 >= end) return null;
  if (stop !== -1 && prompt[stop] === "'") {
    // An opening quote directly after the prefix (and optional `key `); otherwise a later prefix may still match.
    const before = prompt.slice(0, stop);
    if (before.endsWith(PASSPHRASE) || before.endsWith(`${PASSPHRASE}key `)) return prompt.slice(stop + 1, end);
  }
  const at = prompt.indexOf(PASSPHRASE, stop + 1);
  if (at === -1 || at + PASSPHRASE.length >= end) return null;
  const path = prompt.slice(at + PASSPHRASE.length, end);
  return path.startsWith('key ') && path.length > 4 ? path.slice(4) : path;
}

/**
 * `ED25519 key fingerprint is SHA256:abc.` → key type and fingerprint. Same result as
 * `/(\S+) key fingerprint is (\S+?)\.?\s*$/m` (groups 1 and 2), as a linear scan: that regex rescans every run of
 * non-space characters (#196, CodeQL js/polynomial-redos).
 */
function hostKeyFingerprint(prompt: string): { keyType: string; fingerprint: string } | null {
  for (let at = prompt.indexOf(FINGERPRINT); at !== -1; at = prompt.indexOf(FINGERPRINT, at + 1)) {
    let typeStart = at;
    while (typeStart > 0 && !isSpace(prompt[typeStart - 1]!)) typeStart--;
    if (typeStart === at) continue;
    const fpStart = at + FINGERPRINT.length;
    let fpEnd = fpStart;
    while (fpEnd < prompt.length && !isSpace(prompt[fpEnd]!)) fpEnd++;
    if (fpEnd === fpStart) continue;
    // `\s*$` (multiline): only whitespace up to a line break or the end.
    let k = fpEnd;
    while (k < prompt.length && isSpace(prompt[k]!) && !isLineBreak(prompt[k]!)) k++;
    if (k < prompt.length && !isLineBreak(prompt[k]!)) continue;
    const token = prompt.slice(fpStart, fpEnd);
    return { keyType: prompt.slice(typeStart, at), fingerprint: token.length > 1 && token.endsWith('.') ? token.slice(0, -1) : token };
  }
  return null;
}

/** Classifies a git / OpenSSH askpass prompt. */
export function parseAskpassPrompt(prompt: string): AskpassRequest {
  let m = /^Username for '([^']+)':\s*$/.exec(prompt);
  if (m) {
    const u = splitUrl(m[1]!);
    return { kind: 'username', url: m[1]!, protocol: u.protocol, host: u.host, prompt };
  }
  m = /^Password for '([^']+)':\s*$/.exec(prompt);
  if (m) {
    const u = splitUrl(m[1]!);
    return { kind: 'password', url: m[1]!, protocol: u.protocol, host: u.host, ...(u.username ? { username: u.username } : {}), prompt };
  }
  const keyPath = passphraseKeyPath(prompt);
  if (keyPath !== null) return { kind: 'passphrase', keyPath, prompt };
  if (/authenticity of host/i.test(prompt) || /continue connecting/i.test(prompt)) {
    const host = /authenticity of host '([^' (]+)/i.exec(prompt)?.[1] ?? '';
    const fp = hostKeyFingerprint(prompt);
    return { kind: 'host-key', host, ...fp, prompt };
  }
  m = /^([^@\s]+)@([^']+)'s password:\s*$/.exec(prompt);
  if (m) return { kind: 'ssh-password', user: m[1]!, host: m[2]!, prompt };
  return { kind: 'unknown', prompt };
}

/** Answers one prompt through the callbacks; `null` = refuse. Host keys: `'yes'` only on explicit consent. */
export async function answerAskpass(prompt: string, cb: AskpassCallbacks): Promise<string | null> {
  const r = parseAskpassPrompt(prompt);
  switch (r.kind) {
    case 'username':
      return (await cb.onCredentialRequest?.({ field: 'username', protocol: r.protocol, host: r.host, url: r.url, prompt })) ?? null;
    case 'password':
      return (
        (await cb.onCredentialRequest?.({
          field: 'password',
          protocol: r.protocol,
          host: r.host,
          url: r.url,
          ...(r.username ? { username: r.username } : {}),
          prompt,
        })) ?? null
      );
    case 'ssh-password':
      return (
        (await cb.onCredentialRequest?.({ field: 'password', protocol: 'ssh', host: r.host, url: `ssh://${r.user}@${r.host}`, username: r.user, prompt })) ??
        null
      );
    case 'passphrase':
      return (await cb.onPassphrase?.({ keyPath: r.keyPath, prompt })) ?? null;
    case 'host-key': {
      const ok =
        (await cb.onHostKey?.({
          host: r.host,
          ...(r.keyType ? { keyType: r.keyType } : {}),
          ...(r.fingerprint ? { fingerprint: r.fingerprint } : {}),
          prompt,
        })) === true;
      return ok ? 'yes' : null;
    }
    default:
      return (await cb.onOther?.({ prompt })) ?? null;
  }
}

/**
 * Handles one request line from the askpass client (`{"token":"…","prompt":"…"}`) and returns the response line
 * (`{"answer":"…"}` or `{"refused":true}`), newline-terminated. A wrong token is refused without calling back.
 */
export async function handleAskpassRequest(line: string, expectedToken: string, cb: AskpassCallbacks): Promise<string> {
  let req: { token?: unknown; prompt?: unknown };
  try {
    req = JSON.parse(line) as { token?: unknown; prompt?: unknown };
  } catch {
    return '{"refused":true}\n';
  }
  if (typeof req.token !== 'string' || !constantTimeEqual(req.token, expectedToken) || typeof req.prompt !== 'string') return '{"refused":true}\n';
  try {
    const answer = await answerAskpass(req.prompt, cb);
    return answer === null ? '{"refused":true}\n' : `${JSON.stringify({ answer })}\n`;
  } catch {
    return '{"refused":true}\n';
  }
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/**
 * Source of the askpass client (CommonJS, Node built-ins only). The host writes it to app data (e.g.
 * `<userData>/askpass/askpass-main.js`) next to the launcher.
 */
export const ASKPASS_CLIENT_SOURCE = `'use strict';
const net = require('node:net');
const prompt = process.argv[2] || '';
const pipe = process.env.GITEDIT_ASKPASS_PIPE;
const token = process.env.GITEDIT_ASKPASS_TOKEN || '';
if (!pipe) process.exit(1);
const sock = net.connect(pipe);
let buf = '';
sock.setEncoding('utf8');
sock.on('connect', () => sock.write(JSON.stringify({ token, prompt }) + '\\n'));
sock.on('data', (d) => {
  buf += d;
  const i = buf.indexOf('\\n');
  if (i < 0) return;
  let r = {};
  try { r = JSON.parse(buf.slice(0, i)); } catch (e) { r = {}; }
  sock.end();
  if (typeof r.answer === 'string') { process.stdout.write(r.answer + '\\n', () => process.exit(0)); }
  else process.exit(1);
});
sock.on('error', () => process.exit(1));
sock.on('close', () => { if (buf.indexOf('\\n') < 0) process.exit(1); });
`;

/** The launcher `GIT_ASKPASS` / `SSH_ASKPASS` point to (POSIX sh; Git for Windows runs it via its `sh`). Write it with mode 0755. */
export function askpassLauncherScript(): string {
  return '#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "$GITEDIT_ASKPASS_NODE" "$GITEDIT_ASKPASS_MAIN" "$@"\n';
}

/**
 * Environment that enables the bridge for git children (pass as `CliGitEngineOptions.env`). `SSH_ASKPASS_REQUIRE=force`
 * makes OpenSSH 8.4+ use the askpass even with a console. The token authenticates the client to the host's socket.
 */
export function askpassEnv(o: { launcherPath: string; nodePath: string; clientPath: string; pipe: string; token: string }): Record<string, string> {
  return {
    GIT_ASKPASS: o.launcherPath,
    SSH_ASKPASS: o.launcherPath,
    SSH_ASKPASS_REQUIRE: 'force',
    GITEDIT_ASKPASS_NODE: o.nodePath,
    GITEDIT_ASKPASS_MAIN: o.clientPath,
    GITEDIT_ASKPASS_PIPE: o.pipe,
    GITEDIT_ASKPASS_TOKEN: o.token,
  };
}
