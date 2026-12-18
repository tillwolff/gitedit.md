import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { sampleDocx } from '@gitedit/preview/testing';
import { startGitServer, startRelay, tempDir } from '../../../relay/test/helpers';

/** The repository the git tests open (`https://valid.test:<port>/acme/platform.git`). */
export const TEST_REPO_PATH = 'acme/platform.git';
/** A copy of it the edit test pushes to, so the tests that read the other one never see its commit. */
export const EDIT_REPO_PATH = 'acme/handbook.git';
/** Pages for the feature parity test (`parity.spec.ts`, F57): a guide renamed in its history, a page to search for. */
export const PARITY_REPO_PATH = 'acme/guides.git';
/**
 * The same pages without the code (`local-folder.spec.ts`): the web app checks out every file of it, so its clone is
 * what git makes in a folder of the computer, with no file left on the git host (marked skip-worktree in the index).
 */
export const PAGES_REPO_PATH = 'acme/pages.git';
/** A private copy: git answers only with the fake GitHub's token (`https://valid.test:<port>/acme/private.git`). */
export const PRIVATE_REPO_PATH = 'acme/private.git';
/** The code the fake GitHub hands out (`signIn.spec.ts`). */
export const FAKE_USER_CODE = 'WDJB-MJHT';
/** POST here (on `127.0.0.1:<port>`) to confirm the code, as the user would on github.com. */
export const APPROVE_DEVICE_PATH = '/__test/approve-device';
const FAKE_TOKEN = 'ghu_e2eAccessToken';
const FAKE_LOGIN = 'maria-keller';

/**
 * A fake github.com and api.github.com on the git host's origin, which the test build signs in to
 * (`VITE_GITEDIT_TEST_ONLY_GITHUB_ORIGIN`, through the relay): the device flow confirms the code on the second poll,
 * `/api/user` names the account, and `acme/private.git` answers git only with its token (401 without, 403 with
 * another), as github.com does.
 */
function fakeGitHub(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.method === 'POST' && url.pathname === '/login/device/code') {
    req.resume();
    approved = false;
    send(200, {
      device_code: 'e2e-device-code',
      user_code: FAKE_USER_CODE,
      verification_uri: `https://${url.host}/login/device`,
      interval: 1,
      expires_in: 900,
    });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/login/oauth/access_token') {
    req.resume();
    send(200, approved ? { access_token: FAKE_TOKEN, token_type: 'bearer', expires_in: 28_800 } : { error: 'authorization_pending' });
    return true;
  }
  // The test's stand-in for entering the code on github.com: from then on the device flow gets its token.
  if (req.method === 'POST' && url.pathname === APPROVE_DEVICE_PATH) {
    req.resume();
    approved = true;
    send(200, {});
    return true;
  }
  if (url.pathname === '/api/user') {
    if (req.headers.authorization !== `Bearer ${FAKE_TOKEN}`) send(401, { message: 'Bad credentials' });
    else send(200, { login: FAKE_LOGIN, id: 4242, name: 'Maria Keller' });
    return true;
  }
  if (url.pathname.startsWith(`/${PRIVATE_REPO_PATH}/`)) {
    const expected = `Basic ${Buffer.from(`${FAKE_LOGIN}:${FAKE_TOKEN}`).toString('base64')}`;
    if (req.headers.authorization === expected) return false;
    req.resume();
    res.writeHead(req.headers.authorization ? 403 : 401, { 'www-authenticate': 'Basic realm="GitHub"', 'content-length': '0' });
    res.end();
    return true;
  }
  return false;
}
let approved = false;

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

/** A small plain draw.io file: two boxes and an edge. */
const PLAIN_DRAWIO =
  '<mxfile host="e2e">\n  <diagram id="p1" name="Page-1">\n    <mxGraphModel>\n      <root>\n        <mxCell id="0" />\n        <mxCell id="1" parent="0" />\n' +
  '        <mxCell id="a" value="Build" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1"><mxGeometry x="0" y="0" width="120" height="60" as="geometry" /></mxCell>\n' +
  '        <mxCell id="b" value="Release" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1"><mxGeometry x="200" y="0" width="120" height="60" as="geometry" /></mxCell>\n' +
  '        <mxCell id="e" edge="1" parent="1" source="a" target="b"><mxGeometry relative="1" as="geometry" /></mxCell>\n' +
  '      </root>\n    </mxGraphModel>\n  </diagram>\n</mxfile>\n';

/** A small docs repository: pages, an image and code the web app leaves on the git host; two versions of the guide. */
function makeRepository(root: string): void {
  const work = join(root, 'work');
  mkdirSync(join(work, 'docs', 'guides'), { recursive: true });
  mkdirSync(join(work, 'docs', 'img'), { recursive: true });
  mkdirSync(join(work, 'docs', 'media'), { recursive: true });
  mkdirSync(join(work, 'src'), { recursive: true });
  git(work, ['init', '-q', '-b', 'main']);
  writeFileSync(join(work, 'README.md'), '# Platform\n\nThe platform team’s docs.\n');
  writeFileSync(join(work, 'docs', 'README.md'), '# Platform docs\n\n- [Deploy](guides/deploy.md)\n');
  writeFileSync(join(work, 'docs', 'guides', 'deploy.md'), '# Deploy\n\nFirst version of the guide.\n');
  writeFileSync(join(work, 'src', 'app.ts'), 'export const app = 1;\n');
  // Not a real video: the Range test only reads its bytes in parts.
  writeFileSync(join(work, 'docs', 'media', 'clip.mp4'), '0123456789');
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', 'First pages'], '2026-12-01T09:00:00Z');
  writeFileSync(join(work, 'docs', 'guides', 'deploy.md'), '# Deploy\n\nRun the pipeline, then check the dashboard.\n\n![Pipeline](../img/pipeline.svg)\n');
  writeFileSync(
    join(work, 'docs', 'img', 'pipeline.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" fill="#0a0a0a"/></svg>\n',
  );
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', 'Explain the pipeline'], '2026-12-02T09:00:00Z');
  // A Mermaid diagram, a plain draw.io file and a Word document, which render in the sandbox origin's frames
  // (sandbox.spec.ts).
  writeFileSync(
    join(work, 'docs', 'guides', 'architecture.md'),
    `# Architecture\n\n\`\`\`mermaid\ngraph LR; Build-->Release\n\`\`\`\n\n![Flow](../img/flow.drawio)\n`,
  );
  writeFileSync(join(work, 'docs', 'img', 'flow.drawio'), PLAIN_DRAWIO);
  writeFileSync(join(work, 'docs', 'img', 'summary.docx'), sampleDocx([{ heading: 'Q3 summary' }, { paragraph: 'Revenue grew 11%.' }]));
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', 'Draw the architecture'], '2026-12-03T09:00:00Z');
  const bare = join(root, TEST_REPO_PATH);
  mkdirSync(join(root, 'acme'), { recursive: true });
  git(root, ['clone', '-q', '--bare', work, bare]);
  git(bare, ['config', 'uploadpack.allowFilter', 'true']);
  const privateBare = join(root, PRIVATE_REPO_PATH);
  git(root, ['clone', '-q', '--bare', work, privateBare]);
  git(privateBare, ['config', 'uploadpack.allowFilter', 'true']);
  // One more commit, for `acme/pages.git` only: the code moves out, so every file left is one the web app checks out.
  git(work, ['rm', '-q', 'src/app.ts']);
  git(work, ['commit', '-q', '-m', 'Move the code to its own repository'], '2026-12-04T09:00:00Z');
  const pages = join(root, PAGES_REPO_PATH);
  git(root, ['clone', '-q', '--bare', work, pages]);
  git(pages, ['config', 'uploadpack.allowFilter', 'true']);
  rmSync(work, { recursive: true, force: true });
  const edit = join(root, EDIT_REPO_PATH);
  git(root, ['clone', '-q', '--bare', bare, edit]);
  git(edit, ['config', 'uploadpack.allowFilter', 'true']);
  // The edit test pushes (the server runs `git http-backend` with a REMOTE_USER, as an authenticated host would).
  git(edit, ['config', 'http.receivepack', 'true']);
  makeParityRepository(root);
}

/** `acme/guides.git` (`parity.spec.ts`): a guide that was renamed and then changed, and a runbook to search for. */
function makeParityRepository(root: string): void {
  const work = join(root, 'guides-work');
  mkdirSync(join(work, 'docs', 'runbooks'), { recursive: true });
  git(work, ['init', '-q', '-b', 'main']);
  writeFileSync(join(work, 'docs', 'README.md'), '# Team handbook\n\n- [Local development](guides/local-development.md)\n- [Keys](runbooks/keys.md)\n');
  const setup = [
    '# Local development',
    '',
    'Install Node and pnpm, then run the install once.',
    '',
    '## Start',
    '',
    'Run the dev server and open the app.',
    '',
  ];
  writeFileSync(join(work, 'docs', 'setup.md'), setup.join('\n'));
  writeFileSync(
    join(work, 'docs', 'runbooks', 'keys.md'),
    '# Keys\n\nOnce a year, rotate the signing keys and tell the team.\n\nThis is a example of a sentence.\n',
  );
  git(work, ['add', '-A']);
  git(work, ['commit', '-q', '-m', 'Write the setup guide'], '2026-11-01T09:00:00Z');
  mkdirSync(join(work, 'docs', 'guides'), { recursive: true });
  git(work, ['mv', 'docs/setup.md', 'docs/guides/local-development.md']);
  git(work, ['commit', '-q', '-m', 'Move the setup guide into guides'], '2026-11-02T09:00:00Z');
  writeFileSync(join(work, 'docs', 'guides', 'local-development.md'), [...setup, '## Stop', '', 'Press Ctrl C in the terminal.', ''].join('\n'));
  git(work, ['commit', '-q', '-am', 'Say how to stop the dev server'], '2026-11-03T09:00:00Z');
  const bare = join(root, PARITY_REPO_PATH);
  git(root, ['clone', '-q', '--bare', work, bare]);
  git(bare, ['config', 'uploadpack.allowFilter', 'true']);
  rmSync(work, { recursive: true, force: true });
}

/**
 * Playwright's global setup for `pnpm e2e:webapp`: a local HTTPS git host (apps/relay's test helpers: `git
 * http-backend` with the test certificates, `valid.test` → 127.0.0.1) with a fake GitHub sign-in on it, and the relay in front of it, on the ports
 * `webapp.config.ts` chose and built the app for. Returns the teardown.
 */
export default async function setup(): Promise<() => Promise<void>> {
  const root = tempDir('webapp-git');
  makeRepository(root);
  // The tests read what the app pushed (the workers inherit the environment).
  process.env['GITEDIT_WEBAPP_GIT_ROOT'] = root;
  const server = await startGitServer(root, Number(process.env['GITEDIT_WEBAPP_GIT_PORT']), fakeGitHub);
  const origin = `http://127.0.0.1:${process.env['GITEDIT_WEBAPP_TEST_PORT']}`;
  // And the origins of the proxy that can go offline (`fixtures.ts`).
  const offline = (process.env['GITEDIT_WEBAPP_OFFLINE_PORTS'] ?? '').split(',').map((port) => `http://127.0.0.1:${port}`);
  // Every browser and worker of the suite connects from 127.0.0.1: one client address for the relay's limits, which
  // are per person in production.
  const relay = await startRelay(
    server.port,
    { allowedOrigins: [origin, ...offline], maxConcurrent: 48, perMinute: 600 },
    Number(process.env['GITEDIT_WEBAPP_RELAY_PORT']),
  );
  return async () => {
    await relay.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  };
}
