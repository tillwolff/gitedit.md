/**
 * Problem fixtures for the mock ChecksService (Problems board, FR-CHECK-*; the mock option `seedProblems`, dev:web
 * `?problems=1`). The board's problems live in extra pages and in a variant of the deploy page, so the default mock
 * pages (and every test built on them) stay as they are:
 * - `guides/deploy.md`: a broken link to `guides/hotfix.md` (fix: `runbooks/hotfix.md`), "pipline", "Github" three
 *   times (terminology in `.gitedit/checks.json`), "the the", an image without alt text;
 * - `guides/rollback.md`: a broken anchor into the deploy page, merge conflict markers;
 * - `reference/api-keys.md`: something that looks like a GitHub token; `reference/cli.md`: H1 → H3;
 * - `guides/einrichtung.md`: a German page (`lang: de`) with correct compounds and one misspelling, checked once the
 *   German dictionary is installed.
 */
import type { MockPage } from './pages';
import { DEPLOY_MD, MOCK_COMMITS } from './pages';

/** Replaces `needle` once, and fails loudly when the fixture it edits changed. */
function edit(text: string, needle: string, replacement: string): string {
  const at = text.indexOf(needle);
  if (at < 0) throw new Error(`Problem fixture out of date: "${needle}" is not in the deploy page any more.`);
  return text.slice(0, at) + replacement + text.slice(at + needle.length);
}

/** The deploy page with the board's problems (Problems board, page "Deploy to production"). */
export const DEPLOY_MD_WITH_PROBLEMS = [
  (t: string) => edit(t, '[hotfix process](../runbooks/incident-response.md)', '[hotfix process](hotfix.md)'),
  (t: string) =>
    edit(
      t,
      'Every tag runs through the same pipeline. Staging must pass the smoke\ntests before production is updated.\n',
      'Every tag runs through the same pipline. Staging must pass the smoke\ntests before production is updated.\n\n' +
        'Build logs are kept in Github Actions for 90 days, and the the release\nnotes link to them.\n',
    ),
  (t: string) => edit(t, '\n## Deploy steps\n', '\n![](deploy.assets/pipeline.png)\n\n## Deploy steps\n'),
  (t: string) =>
    edit(
      t,
      '| production | app.example.com | Two reviewers |\n',
      '| production | app.example.com | Two reviewers |\n\nProduction approvals are recorded in Github.\n',
    ),
  (t: string) =>
    edit(
      t,
      'git push origin v2.13.2 --force-with-lease\n```\n',
      'git push origin v2.13.2 --force-with-lease\n```\n\nThen mark the release as broken on Github.\n',
    ),
].reduce((text, step) => step(text), DEPLOY_MD);

// Built from parts so the fixture never holds a token-shaped literal (secret scanners); it is random-looking enough
// for the `safety/secret` rule (gh[pousr]_ + 36 characters).
const FAKE_GITHUB_TOKEN = ['ghp', 'R8mQ2xT7vLk4Np9sWc3Yb6Hd1Fj5Gz0Ae2Ku'].join('_');

const ROLLBACK_MD = `---
title: Roll back a release
description: Undo a bad production deploy in a few minutes.
---

# Roll back a release

Follow the [deploy steps](deploy.md#deploy-step) in reverse order. A rollback
takes about five minutes.

## Before you start

- Tell the engineer on call in #incidents.
- Find the last good tag in the release notes.

## Redeploy the last good tag

<<<<<<< HEAD
Push the previous tag again with \`git push origin v2.13.2 --force-with-lease\`.
=======
Redeploy the previous tag from the release dashboard.
>>>>>>> main

## After the rollback

Write a short summary in the incident channel and open a ticket for the fix.
`;

const API_KEYS_MD = `---
title: API keys
description: Create, rotate and revoke keys for the public API.
---

# API keys

Every call to the public API needs a key. Keys belong to a team, not to a
person, so they keep working when people change teams.

## Create a key

1. Open **Settings → API keys** in the admin console.
2. Choose **New key** and give it a name that says where it is used.
3. Copy the key right away. The console shows it only once.

## Scopes

| Scope | Allows |
| --- | --- |
| \`read\` | Reading projects, deploys and logs |
| \`deploy\` | Starting and rolling back deploys |
| \`admin\` | Managing members and keys |

Give each key the smallest scope that works. See the
[status page](https://status.acme.dev/api) when calls fail.

## Rotate a key

1. Create a new key with the same scopes.
2. Update the secret in CI and in the password manager.
3. Revoke the old key once nothing uses it any more.

## Use a key

Send the key in the \`Authorization\` header:

\`\`\`bash
curl -H "Authorization: Bearer $ACME_API_KEY" https://api.acme.dev/v1/projects
\`\`\`

\`\`\`yaml
env:
  GITHUB_TOKEN: ${FAKE_GITHUB_TOKEN}
\`\`\`
`;

const CLI_MD = `# CLI reference

The \`acme\` command line tool deploys, rolls back and inspects releases.

### Install

\`\`\`bash
brew install acme/tap/acme
\`\`\`

## Commands

| Command | What it does |
| --- | --- |
| \`acme deploy <tag>\` | Deploys a tag to staging, then production |
| \`acme rollback\` | Redeploys the previous tag |
| \`acme status\` | Shows what runs in each environment |

See the [full manual](https://docs.acme.dev/cli/v1) for every flag.
`;

const HOTFIX_MD = `# Hotfix process

Hotfixes skip the Friday freeze but need two reviewers. Branch from the
release tag, fix the problem and deploy it with the usual pipeline.
`;

/** German (FR-CHECK-14): correct compounds (Entwicklungsumgebung, Datenbankverbindung, …) and one misspelling. */
const EINRICHTUNG_MD = `---
title: Einrichtung
description: Die Entwicklungsumgebung auf deinem Rechner einrichten.
lang: de
---

# Einrichtung

Diese Anleitung beschreibt die Einrichtung der Entwicklungsumgebung auf deinem
Rechner. Du brauchst Docker und einen Zugang zum Projektverzeichniss.

## Datenbankverbindung

Die Datenbankverbindung steht in der Konfigurationsdatei. Trage dort den
Benutzernamen und das Passwort aus dem Passwortmanager ein.

## Erste Schritte

1. Starte die Dienste mit \`docker compose up\`.
2. Lade die Testdaten mit \`make seed\`.
3. Öffne die Anwendung im Browser.
`;

/** Pages added by `seedProblems` (the deploy page is replaced by {@link DEPLOY_MD_WITH_PROBLEMS}). */
export const MOCK_PROBLEM_PAGES: readonly MockPage[] = [
  { path: 'docs/guides/rollback.md', lastCommit: MOCK_COMMITS.hotfix, text: ROLLBACK_MD },
  { path: 'docs/guides/einrichtung.md', lastCommit: MOCK_COMMITS.rename, text: EINRICHTUNG_MD },
  { path: 'docs/reference/api-keys.md', lastCommit: MOCK_COMMITS.runbooks, text: API_KEYS_MD },
  { path: 'docs/reference/cli.md', lastCommit: MOCK_COMMITS.runbooks, text: CLI_MD },
  { path: 'docs/runbooks/hotfix.md', lastCommit: MOCK_COMMITS.runbooks, text: HOTFIX_MD },
];

/**
 * A page nested deeper than the Markdown parser's limit (R3-15, #186; dev:web `&too-complex=1`; PageTooComplexRead,
 * PageTooComplexEdit): 130 quotes inside each other. Read shows its text as written and Edit its Markdown source, each
 * under a notice.
 */
export const MOCK_TOO_COMPLEX_PAGE: MockPage = {
  path: 'docs/runbooks/nested-quotes.md',
  lastCommit: MOCK_COMMITS.runbooks,
  text: `# Nested quotes\n\nA page someone pushed, with quotes inside quotes:\n\n${'>'.repeat(130)} The innermost quote.\n`,
};

/**
 * `.gitedit/checks.json` of the seeded repository: the terminology behind the board's "Github" problems. Orphan pages
 * are off, as in a repository whose navigation lives elsewhere: the mock's home page links to few pages, and the board
 * shows none.
 */
export const MOCK_CHECKS_JSON = `{
  "version": 1,
  "rules": { "link/orphan-page": "off" },
  "terminology": [{ "use": "GitHub", "avoid": ["Github", "github"] }]
}
`;

/**
 * `.gitedit/checks.json` with two settings the checks cannot use (Settings → Checks "2 problems in this file"; mock
 * option `seedChecksFiles: 'broken'`): a language that is no language tag (line 3) and a severity that does not exist
 * (line 4).
 */
export const MOCK_CHECKS_JSON_BROKEN = `{
  "version": 1,
  "language": "english",
  "rules": { "link/orphan-page": "off", "a11y/link-text": "loud" },
  "terminology": [{ "use": "GitHub", "avoid": ["Github", "github"] }]
}
`;

/**
 * `.gitedit/dictionary.txt` of the seeded repository (mock option `seedChecksFiles`): the platform's product and tool
 * names, sorted, plus one German word (21 words).
 */
export const MOCK_PROJECT_DICTIONARY = `# Project words for spelling checks, one per line
acme
Argo
Buildkite
Datadog
Grafana
Helm
Istio
kubectl
Kubernetes
Kustomize
Loki
monorepo
OAuth
OpenTelemetry
PagerDuty
Postgres
Prometheus
Redis
Terraform
Vault

[de-DE]
Bereitschaftsdienst
`;

/**
 * Answers of the opt-in external link check (FR-CHECK-11; Settings "Check links to other websites"). Other http(s)
 * links of the mock pages answer `ok`.
 */
export const MOCK_EXTERNAL_LINKS: Readonly<Record<string, { readonly status: 'broken' | 'redirect'; readonly code: number; readonly location?: string }>> = {
  'https://docs.acme.dev/cli/v1': { status: 'redirect', code: 301, location: 'https://docs.acme.dev/cli/' },
  'https://status.acme.dev/api': { status: 'broken', code: 404 },
};
