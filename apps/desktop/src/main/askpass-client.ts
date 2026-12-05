import { connect } from 'node:net';

/**
 * Askpass client mode of the app binary (FR-REPO-03, IMPLEMENTATION 3.7). git runs the askpass launcher, which runs
 * `"$GITEDIT_ASKPASS_NODE" "$GITEDIT_ASKPASS_MAIN" <prompt>` with `ELECTRON_RUN_AS_NODE=1`. In development the
 * Electron binary then behaves as Node and runs the client script. Packaged builds have the RunAsNode fuse off
 * (IMPLEMENTATION 3.1), so the same command starts this app's main entry instead; we recognise that invocation
 * here, before any window, lock or protocol is touched, and run the identical client protocol.
 */
export function askpassInvocation(argv: readonly string[], env: NodeJS.ProcessEnv): { prompt: string } | null {
  const main = env['GITEDIT_ASKPASS_MAIN'];
  if (!main || !env['GITEDIT_ASKPASS_PIPE']) return null;
  const i = argv.indexOf(main);
  if (i < 0) return null;
  return { prompt: argv[i + 1] ?? '' };
}

/** Sends `{ token, prompt }` to the host's askpass server and prints the answer; exit code 1 = refused. */
export function runAskpassClient(prompt: string, env: NodeJS.ProcessEnv, exit: (code: number) => void): void {
  const pipe = env['GITEDIT_ASKPASS_PIPE'];
  const token = env['GITEDIT_ASKPASS_TOKEN'] ?? '';
  if (!pipe) return exit(1);
  let buf = '';
  let done = false;
  const finish = (code: number) => {
    if (done) return;
    done = true;
    exit(code);
  };
  const sock = connect(pipe);
  sock.setEncoding('utf8');
  sock.on('connect', () => sock.write(`${JSON.stringify({ token, prompt })}\n`));
  sock.on('data', (d: string) => {
    buf += d;
    const i = buf.indexOf('\n');
    if (i < 0) return;
    let r: { answer?: unknown } = {};
    try {
      r = JSON.parse(buf.slice(0, i)) as { answer?: unknown };
    } catch {
      r = {};
    }
    sock.end();
    if (typeof r.answer === 'string') process.stdout.write(`${r.answer}\n`, () => finish(0));
    else finish(1);
  });
  sock.on('error', () => finish(1));
  sock.on('close', () => {
    if (buf.indexOf('\n') < 0) finish(1);
  });
}
