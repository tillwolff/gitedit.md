/**
 * The MCP relay (FR-AI-35 to FR-AI-40, D-34): this program started by the user's AI tool (Claude Code, Claude Desktop,
 * Cursor, …) with `--mcp`. It speaks MCP to the tool over stdio (`server.ts`) and forwards every request to the running
 * app's host (`host/mcp-hub.ts`) over the private pipe announced in `<userData>/mcp/endpoint.json`; tools run in the app
 * window that has the repository open, so the agent's edits are written like the user's and marked with its name
 * (D-36).
 *
 * - Until the app runs, the server offers no tools and its instructions say to open GitEdit.md; it watches for the
 *   app and announces the tools (`tools/list_changed`) once a repository is offered, and drops them when it quits.
 * - Lightweight: no window, no GPU, its own Chromium profile folder, so it never touches the app's.
 */
import { Socket } from 'node:net';
import { join } from 'node:path';
import { app } from 'electron';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { Hub, SETTLE_MS } from './hub';
import { createRelayServer, type RelayServer } from './server';

/** Runs the relay until the AI tool closes its end of stdio. */
export async function runMcpRelay(): Promise<void> {
  // Everything on stdout belongs to MCP.
  console.log = (...args: unknown[]) => console.error(...args);
  const userDataDir = app.getPath('userData');
  // Its own Chromium profile, so the relay never locks or changes the app's.
  app.setPath('userData', join(userDataDir, 'mcp-relay'));
  app.setPath('sessionData', join(userDataDir, 'mcp-relay'));
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('in-process-gpu');
  try {
    if (process.platform === 'darwin') app.setActivationPolicy('prohibited');
  } catch {
    // older macOS: the dock icon may show briefly
  }

  const hub = new Hub(userDataDir);
  hub.start();
  await hub.settle(SETTLE_MS);

  /** The MCP servers serving this connection (one per protocol era the SDK pins; the catalog updates all). */
  const live = new Set<RelayServer>();
  hub.onCatalog = (c) => {
    for (const s of live) s.apply(c);
  };
  hub.onResourcesChanged = () => {
    for (const s of live) s.resourcesChanged();
  };
  const createServer = () => {
    const entry = createRelayServer(hub, { version: app.getVersion() });
    live.add(entry);
    const close = entry.server.server.onclose;
    entry.server.server.onclose = () => {
      live.delete(entry);
      close?.();
    };
    return entry.server;
  };

  // stdin: Electron's main process has no usable `process.stdin` on Windows; read fd 0 directly.
  const stdin = process.platform === 'win32' ? new Socket({ fd: 0, readable: true, writable: false }) : process.stdin;
  // Both protocol eras (the `initialize` handshake and the stateless revision): the SDK pins one server per connection.
  const handle = serveStdio(() => createServer(), {
    transport: new StdioServerTransport(stdin, process.stdout),
    onerror: (err) => console.error('[mcp]', err.message),
  });
  let exiting = false;
  const exit = () => {
    if (exiting) return;
    exiting = true;
    hub.stop();
    void handle.close().finally(() => app.exit(0));
  };
  stdin.on('end', exit);
  stdin.on('close', exit);
  process.stdout.on('error', exit);
}
