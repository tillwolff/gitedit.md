import { relayOptionsFromEnv } from './config';
import { exitOnUnexpectedErrors } from './crash';
import { createRelay } from './relay';

/**
 * Entry point of the relay's Docker image: listens on `$PORT`, drains open connections on SIGTERM (a deploy), and
 * exits with a report without addresses on an error nothing handled, for the hosting to restart it (crash.ts).
 */
const relay = createRelay(relayOptionsFromEnv(process.env));
// After the configuration: a wrong variable stops the relay with its full message, which names only the variable.
exitOnUnexpectedErrors(process, (text) => process.stderr.write(text));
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
