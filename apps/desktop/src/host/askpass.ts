import { randomBytes } from 'node:crypto';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ASKPASS_CLIENT_SOURCE, askpassEnv, handleAskpassRequest, type AskpassCallbacks } from '@gitedit/git';

/**
 * The host side of the git askpass bridge (FR-REPO-03, IMPLEMENTATION 3.7 "Credentials"):
 *
 * 1. The host writes the launcher (`askpass.sh`) and the client (`askpass-main.cjs`, `ASKPASS_CLIENT_SOURCE`) into
 *    `dir` and listens on a named pipe (Windows) / Unix socket.
 * 2. Every registration gets its own random token and environment (`askpassEnv`; the host's runner swaps in a token
 *    of its own for each git child, `credential-runner.ts`): git runs the launcher, the launcher
 *    runs the client with the app's runtime (`ELECTRON_RUN_AS_NODE=1`; packaged builds without the RunAsNode fuse
 *    handle the client in the main process, see `src/main/askpass-client.ts`), the client sends `{token, prompt}`.
 * 3. The token selects the registration, whose callbacks ask the UI (the host forwards a `credential-request` event
 *    to the renderer and waits for `answerCredentialRequest`). Answers are written back to the client and never kept.
 *
 * Only processes that know a token (git children of this host) can ask; a wrong token is refused without a prompt.
 */
export interface AskpassServer {
  /** Pipe / socket path (the client's `GITEDIT_ASKPASS_PIPE`). */
  readonly pipe: string;
  /** Registers callbacks; returns the env for the git engine and an unregister function. */
  register(callbacks: AskpassCallbacks): { readonly env: Record<string, string>; readonly token: string; dispose(): void };
  close(): Promise<void>;
}

export interface AskpassServerOptions {
  /** Folder for the launcher and client scripts (app data, outside any repository). */
  readonly dir: string;
  /** The runtime the launcher starts the client with (`process.execPath`: Electron in the host, Node in tests). */
  readonly nodePath: string;
  /** Called when a request fails (bad JSON, callback threw); never receives the answer. */
  readonly log?: (message: string) => void;
}

/**
 * The launcher git runs (`GIT_ASKPASS` / `SSH_ASKPASS`; Git for Windows runs it through its `sh`). Unlike the git
 * package's minimal launcher it keeps only the first non-blank line of the client's output: a packaged Electron
 * binary started as the client (RunAsNode fuse off, see `src/main/askpass-client.ts`) writes a stray `\r\n` to stdout
 * on Windows before our code runs, and git would take that empty first line as the answer. Exit 1 = refused.
 * Shell builtins only: Git for Windows' `sh` has no `tr`/`sed` unless its `usr/bin` happens to be on PATH.
 */
export function launcherScript(): string {
  return [
    '#!/bin/sh',
    'out=$(ELECTRON_RUN_AS_NODE=1 "$GITEDIT_ASKPASS_NODE" "$GITEDIT_ASKPASS_MAIN" "$@") || exit 1',
    "cr=$(printf '\\r')",
    'printf \'%s\\n\' "$out" | while IFS= read -r line; do',
    '  line=${line%"$cr"}',
    '  case $line in *[![:space:]]*) printf \'%s\\n\' "$line"; exit 0 ;; esac',
    'done',
    '',
  ].join('\n');
}

/** Longest request line accepted from a client (prompts are short). */
const MAX_LINE = 64 * 1024;

export async function startAskpassServer(o: AskpassServerOptions): Promise<AskpassServer> {
  await mkdir(o.dir, { recursive: true });
  const launcherPath = join(o.dir, 'askpass.sh');
  const clientPath = join(o.dir, 'askpass-main.cjs');
  await writeFile(launcherPath, launcherScript(), { mode: 0o755 });
  await chmod(launcherPath, 0o755).catch(() => {});
  await writeFile(clientPath, ASKPASS_CLIENT_SOURCE);

  const id = `${process.pid}-${randomBytes(6).toString('hex')}`;
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\gitedit-askpass-${id}` : join(tmpdir(), `gitedit-askpass-${id}.sock`);
  const registrations = new Map<string, AskpassCallbacks>();
  const sockets = new Set<Socket>();

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding('utf8');
    let buf = '';
    let handled = false;
    socket.on('data', (chunk: string) => {
      if (handled) return;
      buf += chunk;
      if (buf.length > MAX_LINE) {
        handled = true;
        socket.end('{"refused":true}\n');
        return;
      }
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      handled = true;
      const line = buf.slice(0, nl);
      void answer(line).then(
        (response) => socket.end(response),
        () => socket.end('{"refused":true}\n'),
      );
    });
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });

  const answer = async (line: string): Promise<string> => {
    let token: unknown;
    try {
      token = (JSON.parse(line) as { token?: unknown }).token;
    } catch {
      o.log?.('askpass: malformed request');
      return '{"refused":true}\n';
    }
    const cb = typeof token === 'string' ? registrations.get(token) : undefined;
    if (!cb || typeof token !== 'string') {
      o.log?.('askpass: request with an unknown token refused');
      return '{"refused":true}\n';
    }
    return handleAskpassRequest(line, token, cb);
  };

  if (process.platform !== 'win32') await rm(pipe, { force: true }).catch(() => {});
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(pipe, () => {
      server.off('error', reject);
      resolve();
    });
  });
  if (process.platform !== 'win32') await chmod(pipe, 0o600).catch(() => {});

  return {
    pipe,
    register(callbacks) {
      const token = randomBytes(24).toString('hex');
      registrations.set(token, callbacks);
      return {
        token,
        env: askpassEnv({ launcherPath, nodePath: o.nodePath, clientPath, pipe, token }),
        dispose: () => void registrations.delete(token),
      };
    },
    async close() {
      registrations.clear();
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (process.platform !== 'win32') await rm(pipe, { force: true }).catch(() => {});
    },
  };
}
