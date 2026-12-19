import type { ConnectionTest, ModelInfo, ModelRequest, ModelStreamEvent, ProviderConfig } from '@gitedit/ai';
import type { AiAccountsBackend, AiBackend, AiMcpBackend, McpBackendEvent, McpRequest, McpResponse } from '@gitedit/app/services/real';
import { Emitter, GitEditError, isGitEditError } from '@gitedit/platform';
import type { AiKeyStateWire, McpResponseWire } from '@gitedit/platform-electron';
import type { HostConnection, MainClient } from '@gitedit/platform-electron/renderer';

/**
 * The desktop's AI backend (FR-AI-29, FR-AI-35, D-42): provider requests run in the host (which alone has the API keys
 * and runs the GitHub Copilot and Codex runtimes) and come back as `ai-stream` events; each key is stored by main (OS
 * keychain) and never read back; sign-ins run in the host and report progress as `ai-account` events; MCP requests of
 * the user's AI tools arrive from the host's hub as `mcp-request` events and are answered with `mcpRespond`. A host
 * restarted after a crash (B3) gets the window's last published state again, so AI tools find the window.
 */
export function createDesktopAiBackend(host: HostConnection, main: MainClient): AiBackend {
  let seq = 0;
  const keyView = (k: AiKeyStateWire) => ({ status: k.status, hint: k.hint });

  async function* stream(config: ProviderConfig, request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelStreamEvent> {
    const streamId = `ai-${Date.now().toString(36)}-${++seq}`;
    const queue: ModelStreamEvent[] = [];
    let wake: (() => void) | null = null;
    let finished = false;
    let failure: unknown = null;
    const off = host.on('ai-stream', (p) => {
      if (p.streamId !== streamId) return;
      queue.push(p.event as unknown as ModelStreamEvent);
      wake?.();
    });
    const call = host.remote.aiStream(streamId, config, request as unknown as Record<string, unknown>, signal).then(
      () => {
        finished = true;
        wake?.();
      },
      (err: unknown) => {
        failure = err;
        finished = true;
        wake?.();
      },
    );
    try {
      for (;;) {
        const next = queue.shift();
        if (next) {
          yield next;
          continue;
        }
        if (finished) break;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = null;
      }
      await call;
      // Events that arrived together with the end of the call.
      while (queue.length) yield queue.shift()!;
      if (failure)
        throw isGitEditError(failure) ? failure : new GitEditError('NETWORK', failure instanceof Error ? failure.message : String(failure), { cause: failure });
    } finally {
      off();
    }
  }

  // --- accounts (D-42) ---------------------------------------------------------------------------------------------
  const accounts: AiAccountsBackend = {
    account: async (provider) => host.remote.aiAccount(provider),
    async signIn(provider, o) {
      const signInId = `signin-${Date.now().toString(36)}-${++seq}`;
      let opened: string | null = null;
      const off = host.on('ai-account', (p) => {
        if (p.signInId !== signInId) return;
        // The runtime's sign-in page opens in the browser by itself, once (the user pressed "Sign in"); Settings offers
        // to open it again.
        const url = p.account.verification?.url ?? null;
        if (url && url !== opened) {
          opened = url;
          void main.remote.openExternal(url).catch(() => {});
        }
        o.onProgress(p.account);
      });
      try {
        return await host.remote.aiSignIn(signInId, provider, o.signal);
      } finally {
        off();
      }
    },
    signOut: async (provider) => host.remote.aiSignOut(provider),
  };

  // --- MCP ---------------------------------------------------------------------------------------------------------
  const events = new Emitter<McpBackendEvent>();
  host.on('mcp-event', (e) => events.emit(e as McpBackendEvent));
  let handler: ((request: McpRequest, signal: AbortSignal) => Promise<McpResponse>) | null = null;
  const running = new Map<string, AbortController>();
  host.on('mcp-cancel', ({ requestId }) => running.get(requestId)?.abort());
  host.on('mcp-request', ({ requestId, request }) => {
    const ctrl = new AbortController();
    running.set(requestId, ctrl);
    const h = handler;
    const work = h ? h(request as McpRequest, ctrl.signal) : Promise.reject(new GitEditError('UNSUPPORTED', 'This window does not answer AI tools.'));
    work
      .then(
        (ok) => void host.remote.mcpRespond(requestId, { ok: ok as unknown as McpResponseWire }).catch(() => {}),
        (err: unknown) => void host.remote.mcpRespond(requestId, { error: err instanceof Error ? err.message : String(err) }).catch(() => {}),
      )
      .finally(() => running.delete(requestId));
  });

  let published: Parameters<AiMcpBackend['publish']>[0] | null = null;
  host.onReconnect?.(() => {
    if (published) void host.remote.mcpPublish(published).catch(() => {});
  });
  const mcp: AiMcpBackend = {
    command: () => main.remote.mcpCommand(),
    publish(state) {
      published = state;
      void host.remote.mcpPublish(state).catch(() => {});
    },
    events,
    answer: (id, allow) => host.remote.mcpAnswer(id, allow),
    disconnect: (client) => host.remote.mcpDisconnect(client),
    serve(h) {
      handler = h;
    },
  };

  return {
    key: async (provider) => keyView(await main.remote.aiKey(provider)),
    setKey: async (provider, k, o) => keyView(await main.remote.setAiKey(provider, k, o?.endpoint !== undefined ? { endpoint: o.endpoint } : undefined)),
    removeKey: async (provider) => keyView(await main.remote.removeAiKey(provider)),
    accounts,
    stream,
    models: async (config): Promise<readonly ModelInfo[]> => host.remote.aiModels(config),
    test: async (config): Promise<ConnectionTest> => host.remote.aiTest(config),
    forget: (session) => void host.remote.aiForgetSession(session).catch(() => {}),
    mcp,
  };
}
