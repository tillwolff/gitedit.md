import { createParseCore, type ParseMessage } from './parseCore';

/**
 * Parse worker entry (R3-15, #186): whole pages parsed where a page that takes the Markdown parser too long can be
 * ended. Started and ended by `parseGuard.ts` (from the main thread, and from the workspace worker for its indexes);
 * the logic lives in `parseCore.ts`. It says `ready` first, so the guard tells a worker that does not start from a
 * page that takes too long.
 */
const core = createParseCore();
const scope = self as unknown as { postMessage(m: unknown): void; addEventListener(type: 'message', l: (e: { data: unknown }) => void): void };
scope.addEventListener('message', (e) => {
  const reply = core.handle(e.data as ParseMessage);
  if (reply) scope.postMessage(reply);
});
scope.postMessage({ ready: true });
