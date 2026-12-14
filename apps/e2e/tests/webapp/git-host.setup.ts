import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startGitServer, startRelay, tempDir } from '../../../relay/test/helpers';

/** The repository the git tests open (`https://valid.test:<port>/acme/platform.git`). */
export const TEST_REPO_PATH = 'acme/platform.git';
/** A copy of it the edit test pushes to, so the tests that read the other one never see its commit. */
export const EDIT_REPO_PATH = 'acme/handbook.git';

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Maria Keller',
  GIT_AUTHOR_EMAIL: 'maria@example.com',
  GIT_COMMITTER_NAME: 'Maria Keller',
  GIT_COMMITTER_EMAIL: 'maria@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
};
const git = (cwd: string, args: string[], date?: string) =>
  execFileSync('git', args, { cwd, env: date ? { ...ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : ENV, encoding: 'utf8' });

/** A small docs repository: pages, an image and code the web app leaves on the git host; two versions of the guide. */
function makeRepository(root: string): void {
  const work = join(root, 'work');
  mkdirSync(join(work, 'docs', 'guides'), { recursive: true });
  mkdirSync(join(work, 'docs', 'img'), { recursive: true });
  mkdirSync(join(work, 'src'), { recursive: true });
  git(work, ['init', '-q', '-b', 'main']);
  writeFileSync(join(work, 'README.md'), '# Platform\n\nThe platform team’s docs.\n');
  writeFileSync(join(work, 'docs', 'README.md'), '# Platform docs\n\n- [Deploy](guides/deploy.md)\n');
  writeFileSync(join(work, 'docs', 'guides', 'deploy.md'), '# Deploy\n\nFirst version of the guide.\n');
  writeFileSync(join(work, 'src', 'app.ts'), 'export const app = 1;\n');
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', 'First pages'], '2026-12-01T09:00:00Z');
  writeFileSync(join(work, 'docs', 'guides', 'deploy.md'), '# Deploy\n\nRun the pipeline, then check the dashboard.\n\n![Pipeline](../img/pipeline.svg)\n');
  writeFileSync(
    join(work, 'docs', 'img', 'pipeline.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" fill="#0a0a0a"/></svg>\n',
  );
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', 'Explain the pipeline'], '2026-12-02T09:00:00Z');
  const bare = join(root, TEST_REPO_PATH);
  mkdirSync(join(root, 'acme'), { recursive: true });
  git(root, ['clone', '-q', '--bare', work, bare]);
  git(bare, ['config', 'uploadpack.allowFilter', 'true']);
  rmSync(work, { recursive: true, force: true });
  const edit = join(root, EDIT_REPO_PATH);
  git(root, ['clone', '-q', '--bare', bare, edit]);
  git(edit, ['config', 'uploadpack.allowFilter', 'true']);
  // The edit test pushes (the server runs `git http-backend` with a REMOTE_USER, as an authenticated host would).
  git(edit, ['config', 'http.receivepack', 'true']);
}

/**
 * Playwright's global setup for `pnpm e2e:webapp`: a local HTTPS git host (apps/relay's test helpers: `git
 * http-backend` with the test certificates, `valid.test` → 127.0.0.1) and the relay in front of it, on the ports
 * `webapp.config.ts` chose and built the app for. Returns the teardown.
 */
export default async function setup(): Promise<() => Promise<void>> {
  const root = tempDir('webapp-git');
  makeRepository(root);
  // The tests read what the app pushed (the workers inherit the environment).
  process.env['GITEDIT_WEBAPP_GIT_ROOT'] = root;
  const server = await startGitServer(root, Number(process.env['GITEDIT_WEBAPP_GIT_PORT']));
  const origin = `http://127.0.0.1:${process.env['GITEDIT_WEBAPP_TEST_PORT']}`;
  const relay = await startRelay(server.port, { allowedOrigins: [origin] }, Number(process.env['GITEDIT_WEBAPP_RELAY_PORT']));
  return async () => {
    await relay.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  };
}
