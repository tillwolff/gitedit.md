/**
 * @gitedit/rpc — birpc over MessagePort / Electron MessagePortMain / Worker, with AbortSignal bridging,
 * transferables and typed error serialization. Runs in every realm (renderer, workers, Electron main, host).
 *
 * Owns IMPLEMENTATION 2.3 (process wiring) and 3.3 "Worker RPC". Requirement IDs: NFR-03 (off-main-thread work),
 * NFR-07 (validated IPC).
 */
export * from './endpoints';
export * from './rpc';
export * from './switchable';

/** Every RPC surface in GitEdit includes this for health checks and the Electron smoke test. */
export interface PingApi {
  ping(payload?: string): Promise<PingResult>;
}

export interface PingResult {
  readonly pong: true;
  /** Who answered: `'host'`, `'main'`, `'workspace-worker'`, `'markdown-worker'`, ... */
  readonly from: string;
  readonly echo: string | undefined;
  /** ms since epoch on the answering side. */
  readonly at: number;
}

export function createPingHandler(from: string): PingApi {
  return {
    ping: async (payload) => ({ pong: true, from, echo: payload, at: Date.now() }),
  };
}
