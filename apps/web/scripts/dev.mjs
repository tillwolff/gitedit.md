// `pnpm dev:webapp`: the web app's Vite dev server on http://127.0.0.1:5320 with a sandbox origin next to it, so Mermaid,
// the Word and PowerPoint viewer and draw.io work in dev as deployed (D-60, apps/web-sandbox). It builds the sandbox
// for the dev server's origin into node_modules/.cache/gitedit-dev-sandbox, serves it with the image's headers
// (apps/web-sandbox serve.mjs) on http://localhost:5321 (another site than 127.0.0.1, as deployed), and starts Vite
// with VITE_SANDBOX_ORIGIN naming it.
//
//   GITEDIT_WEBAPP_PORT=5330            another port for the app (the sandbox build accepts that origin)
//   GITEDIT_DEV_SANDBOX_PORT=5331       another port for the sandbox
//   GITEDIT_DEV_SANDBOX=reuse           reuse the last dev build of the sandbox when it was made for this origin (no ~15 s build)
//   GITEDIT_DEV_SANDBOX=off             no sandbox, as before: simple Word and PowerPoint views, no diagrams
//   VITE_SANDBOX_ORIGIN=<origin>        frame a sandbox you serve yourself (no build here)
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const webDir = resolve(here, '..');

/** Where the dev build of the sandbox goes: below node_modules, so git, the linters and the formatter ignore it. */
export const DEV_SANDBOX_DIR = resolve(webDir, 'node_modules/.cache/gitedit-dev-sandbox');

/** The sandbox's port in dev (the app's is apps/web/vite.config.ts `WEBAPP_PORT`, 5320). */
export const DEV_SANDBOX_PORT = 5321;

/**
 * What `pnpm dev:webapp` does about the sandbox for `env`: `none` (GITEDIT_DEV_SANDBOX=off), `external` (the developer's
 * own VITE_SANDBOX_ORIGIN), else `build` or `reuse` a local one on localhost for the dev server's origin.
 */
export function devSandboxPlan(env) {
  const appPort = Number(env.GITEDIT_WEBAPP_PORT ?? 5320);
  const sandboxPort = Number(env.GITEDIT_DEV_SANDBOX_PORT ?? DEV_SANDBOX_PORT);
  if (!isPort(appPort)) throw new Error(`GITEDIT_WEBAPP_PORT: "${env.GITEDIT_WEBAPP_PORT}" is not a port.`);
  const appOrigin = `http://127.0.0.1:${appPort}`;
  const mode = (env.GITEDIT_DEV_SANDBOX ?? '').trim().toLowerCase();
  if (mode === 'off') return { kind: 'none', appOrigin };
  if (env.VITE_SANDBOX_ORIGIN) return { kind: 'external', appOrigin, sandboxOrigin: env.VITE_SANDBOX_ORIGIN };
  if (mode !== '' && mode !== 'reuse' && mode !== 'build') throw new Error(`GITEDIT_DEV_SANDBOX: "${env.GITEDIT_DEV_SANDBOX}" is not off, reuse or build.`);
  if (!isPort(sandboxPort) || sandboxPort === appPort)
    throw new Error(`GITEDIT_DEV_SANDBOX_PORT: "${env.GITEDIT_DEV_SANDBOX_PORT}" is not a free port next to the app's ${appPort}.`);
  return { kind: mode === 'reuse' ? 'reuse' : 'build', appOrigin, sandboxPort, sandboxOrigin: `http://localhost:${sandboxPort}` };
}

const isPort = (port) => Number.isInteger(port) && port > 0 && port <= 65535;

/** Whether `dir` holds a sandbox build (its `sandbox.json`) made for exactly `appOrigins`. */
export function builtFor(dir, appOrigins) {
  const info = resolve(dir, 'sandbox.json');
  if (!existsSync(info)) return false;
  try {
    const built = JSON.parse(readFileSync(info, 'utf8')).appOrigins;
    return Array.isArray(built) && built.length === appOrigins.length && built.every((origin, i) => origin === appOrigins[i]);
  } catch {
    return false;
  }
}

async function main() {
  const plan = devSandboxPlan(process.env);
  let sandbox = null;
  if (plan.kind === 'build' || plan.kind === 'reuse') {
    const { buildSandbox } = await import('../../web-sandbox/build.mjs');
    const { serveSandbox } = await import('../../web-sandbox/serve.mjs');
    const appOrigins = [plan.appOrigin];
    if (plan.kind === 'reuse' && builtFor(DEV_SANDBOX_DIR, appOrigins))
      console.log(`[dev:webapp] reusing the sandbox in ${DEV_SANDBOX_DIR} (built earlier: changes since then are not in it)`);
    else await buildSandbox({ outDir: DEV_SANDBOX_DIR, appOrigins, log: (line) => console.log(line) });
    try {
      sandbox = await serveSandbox({ dir: DEV_SANDBOX_DIR, port: plan.sandboxPort, host: 'localhost', appOrigins });
    } catch (error) {
      throw new Error(
        `[dev:webapp] the sandbox cannot listen on ${plan.sandboxOrigin} (${error.code ?? error.message}): set GITEDIT_DEV_SANDBOX_PORT or GITEDIT_DEV_SANDBOX=off.`,
        {
          cause: error,
        },
      );
    }
    process.env.VITE_SANDBOX_ORIGIN = plan.sandboxOrigin;
    console.log(`[dev:webapp] sandbox (Mermaid, Office viewer, draw.io) on ${plan.sandboxOrigin}`);
  } else if (plan.kind === 'external') console.log(`[dev:webapp] framing the sandbox on ${plan.sandboxOrigin}`);
  else console.log('[dev:webapp] no sandbox (GITEDIT_DEV_SANDBOX=off): diagrams and the Office viewer are off');

  const { createServer } = await import('vite');
  const server = await createServer({ configFile: resolve(webDir, 'vite.config.ts'), root: webDir });
  await server.listen();
  server.printUrls();
  server.bindCLIShortcuts({ print: true });
  const stop = async () => {
    await server.close();
    sandbox?.close();
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    // The stack and the cause too: a failed sandbox build says where.
    console.error(error instanceof Error ? (error.stack ?? error.message) : error);
    if (error instanceof Error && error.cause) console.error('Caused by:', error.cause);
    process.exit(1);
  });
}
