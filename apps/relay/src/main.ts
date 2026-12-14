import { relayOptionsFromEnv } from './config';
import { createRelay } from './relay';

/** Entry point of the relay's Docker image: listens on `$PORT`, drains open connections on SIGTERM (a deploy). */
const relay = createRelay(relayOptionsFromEnv(process.env));
const port = Number(process.env.PORT ?? 8080);
relay.server.listen(port, () => {
  process.stdout.write(`relay listening on ${port}\n`);
});
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    void relay.close(Number(process.env.RELAY_DRAIN_MS ?? 60_000)).then(() => process.exit(0));
  });
}
