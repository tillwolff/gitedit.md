// Everything outside docs/: a small pnpm monorepo (apps/, packages/, infra/, .github/) with source
// code and Markdown files in the numbers the Setup board shows (.github 3, apps 61, infra 9,
// packages 87, repo root 3; docs/ adds 15 for 178 in total), plus .gitedit/config.yml and AGENTS.md.

import { F, md, encodeText } from './util.mjs';

export const REPO_NAME = 'acme/platform';

export const gitEditConfig = md`
  # GitEdit.md repository settings. See REQUIREMENTS.md section 12.
  version: 1

  spaces:
    - name: Platform docs
      root: docs

  exclude: ["**/node_modules/**", "docs/_drafts/**"]

  pages:
    folderPageFiles: [README.md, index.md]   # first match wins
    titleSource: frontmatter-h1-filename
    treeLabel: title
    order: orderFile                         # folders without a .order file sort alphabetically
    orderFile: .order
    templatesDir: .gitedit/templates

  assets:
    strategy: page-assets-folder
    pageAssetsDir: "{pageName}.assets"
    rootAssetsDir: assets
    fileName: "{slug}.{ext}"
    pasteImageFormat: png
    maxImageWidth: 2000
    warnSizeKB: 1024

  diagrams:
    defaultFormat: drawio.png
    exportPage: 0

  markdown:
    bullet: "-"
    emphasis: "_"
    strong: "**"
    headingStyle: atx
    lineWrap: preserve
    frontMatterSchema: .gitedit/frontmatter.schema.json

  git:
    protectedBranches: [main]
    branchPrefix: docs/
    commitTemplate: "docs: {summary}"
    pullStrategy: rebase

  ai:
    llmsTxt: { enabled: true, path: llms.txt, full: false }
`;

export const frontMatterSchema =
  JSON.stringify(
    {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      title: 'Platform docs front matter',
      type: 'object',
      properties: {
        title: { type: 'string' },
        description: { type: 'string', maxLength: 160 },
        owner: { type: 'string', pattern: '^@[a-z0-9-]+$' },
        status: { enum: ['draft', 'published', 'deprecated', 'proposed', 'accepted', 'superseded'] },
        last_reviewed: { type: 'string', format: 'date' },
        date: { type: 'string', format: 'date' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: true,
    },
    null,
    2,
  ) + '\n';

export const agentsMd = md`
  # AGENTS.md

  Instructions for AI coding agents working in this repository.

  ## Docs

  - Product and engineering docs live in \`docs/\`. GitEdit.md opens that folder as the
    wiki; see \`.gitedit/config.yml\`.
  - Every page is a Markdown file with YAML front matter: \`title\`, \`description\`,
    \`owner\`, \`status\` (\`draft\` or \`published\`), \`last_reviewed\` and \`tags\`.
  - A folder with a \`README.md\` (or \`index.md\`) is a folder page. Put images next to
    the page in \`<page>.assets/\`.
  - Use relative links between pages, for example
    \`[Deploy steps](../guides/deploy.md#deploy-steps)\`.
  - Do not rewrap or reformat lines you did not change. Keep line endings as they are.

  ## Code

  - pnpm workspaces: apps in \`apps/\`, libraries in \`packages/\`, infrastructure in \`infra/\`.
  - \`pnpm test\` runs all unit tests, \`pnpm lint\` checks formatting.

  ## Git

  - \`main\` is protected. Work on a branch; docs branches are named \`docs/<topic>\`.
  - Commit messages: \`docs: <summary>\` for docs, Conventional Commits for code.
`;

const rootReadme = md`
  # Acme platform

  The monorepo for the Acme platform: the API, the worker, the web and admin clients,
  shared packages and the infrastructure code.

  | Folder | What is in it |
  | --- | --- |
  | \`apps/\` | Deployable applications |
  | \`packages/\` | Shared libraries |
  | \`infra/\` | Terraform and Kubernetes |
  | \`docs/\` | Product and engineering docs, edited with GitEdit.md |

  ## Quick start

  ${F}bash
  pnpm install
  make dev
  ${F}

  See [Getting started](docs/getting-started.md) for the full setup.
`;

const contributing = md`
  # Contributing

  1. Create a branch from \`main\`. Docs branches start with \`docs/\`.
  2. Keep pull requests small and focused.
  3. Every pull request needs one review from the owning team (see \`.github/CODEOWNERS\`).
  4. Update the docs in \`docs/\` in the same pull request as the code.
`;

const gitignore = md`
  node_modules/
  dist/
  coverage/
  .env
  .env.*
  .DS_Store
  *.log
  *.local.md
`;

const gitattributes = md`
  *.png binary
  *.drawio.png binary
`;

const editorconfig = md`
  root = true

  [*]
  charset = utf-8
  end_of_line = lf
  insert_final_newline = true
  indent_style = space
  indent_size = 2

  [*.md]
  trim_trailing_whitespace = false
`;

const rootPackageJson =
  JSON.stringify(
    {
      name: 'acme-platform',
      private: true,
      packageManager: 'pnpm@11.20.0',
      scripts: { dev: 'pnpm -r --parallel dev', test: 'pnpm -r test', lint: 'pnpm -r lint' },
    },
    null,
    2,
  ) + '\n';

const workspaceYaml = md`
  packages:
    - apps/*
    - packages/*
`;

const TOPICS = [
  'configuration', 'authentication', 'errors', 'rate-limits', 'pagination', 'webhooks', 'logging',
  'metrics', 'tracing', 'caching', 'migrations', 'feature-flags', 'deployment', 'troubleshooting',
  'performance', 'security', 'accessibility', 'routing', 'state-management', 'styling', 'testing',
  'releases', 'jobs', 'queues', 'retries', 'scheduling', 'permissions', 'audit-log', 'commands',
  'shell-completion', 'plugins', 'localization', 'environment-variables', 'health-checks',
  'backups', 'upgrades', 'versioning', 'observability', 'incidents', 'onboarding',
];

function titleCase(slug) {
  const s = slug.replace(/-/g, ' ');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function topicDoc(owner, topic) {
  return md`
    # ${titleCase(topic)}

    How \`${owner}\` handles ${topic.replace(/-/g, ' ')}.

    ## Overview

    This page describes the defaults and the settings you can change.

    ## Settings

    | Setting | Default |
    | --- | --- |
    | \`${topic}.enabled\` | \`true\` |
  `;
}

function pkgJson(name, extra = {}) {
  return (
    JSON.stringify(
      { name, version: '0.0.0', private: true, type: 'module', scripts: { test: 'vitest run', lint: 'oxlint .' }, ...extra },
      null,
      2,
    ) + '\n'
  );
}

const APPS = [
  ['api', 15, 'The public HTTP API.'],
  ['web', 12, 'The React web client.'],
  ['worker', 10, 'Background jobs and event consumers.'],
  ['admin', 8, 'The internal admin console.'],
  ['cli', 6, 'The `acme` command line tool.'],
];

const PACKAGES = [
  ['ui', 8], ['config', 7], ['db', 6], ['events', 6], ['auth', 6], ['search', 5],
  ['logger', 5], ['http', 5], ['testing', 4], ['i18n', 4], ['feature-flags', 4], ['billing-sdk', 3],
];

export const apiClientTs = (v) =>
  v === 'retry'
    ? md`
        import { request } from '@acme/http';

        const IDEMPOTENT = new Set(['GET', 'PUT', 'DELETE']);

        export async function call(method, path, body) {
          const attempts = IDEMPOTENT.has(method) ? 3 : 1;
          let last;
          for (let i = 0; i < attempts; i += 1) {
            try {
              return await request(method, path, body);
            } catch (err) {
              last = err;
            }
          }
          throw last;
        }
      `
    : md`
        import { request } from '@acme/http';

        export async function call(method, path, body) {
          return request(method, path, body);
        }
      `;

/** All files of the initial monorepo commit (path -> Buffer). */
export function monorepoFiles() {
  const files = new Map();
  const put = (p, s) => files.set(p, Buffer.isBuffer(s) ? s : encodeText(s));

  put('README.md', rootReadme);
  put('AGENTS.md', agentsMd);
  put('CONTRIBUTING.md', contributing);
  put('.gitignore', gitignore);
  put('.gitattributes', gitattributes);
  put('.editorconfig', editorconfig);
  put('package.json', rootPackageJson);
  put('pnpm-workspace.yaml', workspaceYaml);

  // .github: 3 Markdown files
  put('.github/PULL_REQUEST_TEMPLATE.md', md`
    ## What changed

    ## How to test

    - [ ] Docs updated
  `);
  put('.github/ISSUE_TEMPLATE/bug_report.md', md`
    ---
    name: Bug report
    about: Something does not work
    ---

    ## What happened

    ## What you expected
  `);
  put('.github/ISSUE_TEMPLATE/feature_request.md', md`
    ---
    name: Feature request
    about: Suggest an idea
    ---

    ## The problem

    ## The idea
  `);
  put('.github/CODEOWNERS', md`
    /docs/            @acme/platform-team
    /docs/runbooks/   @acme/sre-team
    /apps/web/        @acme/web-team
  `);
  put('.github/workflows/ci.yml', md`
    name: ci
    on: [push, pull_request]
    jobs:
      test:
        runs-on: ubuntu-latest
        steps:
          - uses: actions/checkout@v4
          - run: pnpm install --frozen-lockfile
          - run: pnpm test
  `);

  // apps: 61 Markdown files
  let t = 0;
  for (const [name, docs, about] of APPS) {
    put(`apps/${name}/README.md`, md`
      # ${name}

      ${about}

      ${F}bash
      pnpm --filter ${name} dev
      ${F}
    `);
    put(`apps/${name}/CHANGELOG.md`, md`
      # Changelog

      ## 2.13.0

      - Maintenance release.
    `);
    put(`apps/${name}/package.json`, pkgJson(`@acme/${name}`, { scripts: { dev: 'node src/index.js', test: 'vitest run' } }));
    put(`apps/${name}/src/index.ts`, md`
      export function start() {
        console.log('${name} started');
      }
    `);
    for (let i = 0; i < docs; i += 1) {
      const topic = TOPICS[t % TOPICS.length];
      t += 1;
      put(`apps/${name}/docs/${topic}.md`, topicDoc(name, topic));
    }
  }
  put('apps/api/src/client.ts', apiClientTs('plain'));
  put('apps/api/src/server.ts', md`
    import { createServer } from 'node:http';

    export function listen(port = 8080) {
      return createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }).listen(port);
    }
  `);
  put('apps/web/src/App.tsx', md`
    export function App() {
      return <main>Acme</main>;
    }
  `);
  put('apps/worker/src/jobs.ts', md`
    export const jobs = ['deploy', 'notify', 'cleanup'];
  `);

  // packages: 87 Markdown files
  for (const [name, docs] of PACKAGES) {
    put(`packages/${name}/README.md`, md`
      # @acme/${name}

      Shared ${name.replace(/-/g, ' ')} code for the Acme apps.
    `);
    put(`packages/${name}/CHANGELOG.md`, md`
      # Changelog

      ## 1.4.0

      - Maintenance release.
    `);
    put(`packages/${name}/package.json`, pkgJson(`@acme/${name}`, { main: 'src/index.ts' }));
    put(`packages/${name}/src/index.ts`, md`
      export const name = '@acme/${name}';
    `);
    for (let i = 0; i < docs; i += 1) {
      const topic = TOPICS[t % TOPICS.length];
      t += 1;
      put(`packages/${name}/docs/${topic}.md`, topicDoc(`@acme/${name}`, topic));
    }
  }

  // infra: 9 Markdown files
  put('infra/README.md', md`
    # Infrastructure

    Terraform for cloud resources, Helm charts for the services, Dockerfiles for local development.
  `);
  put('infra/terraform/README.md', md`
    # Terraform

    Run \`terraform plan\` from this folder. State lives in the shared bucket.
  `);
  for (const mod of ['network', 'database', 'cluster']) {
    put(`infra/terraform/modules/${mod}/README.md`, md`
      # ${mod} module

      Creates the ${mod} resources for one region.
    `);
    put(`infra/terraform/modules/${mod}/main.tf`, md`
      variable "region" {
        type = string
      }
    `);
  }
  put('infra/terraform/main.tf', md`
    module "network" {
      source = "./modules/network"
      region = "eu-west-1"
    }
  `);
  put('infra/k8s/README.md', md`
    # Kubernetes

    Helm charts for the services. Values per environment live next to each chart.
  `);
  for (const chart of ['api', 'worker']) {
    put(`infra/k8s/charts/${chart}/README.md`, md`
      # ${chart} chart

      Deploys the ${chart} with its config map and service.
    `);
    put(`infra/k8s/charts/${chart}/values.yaml`, md`
      replicas: 2
      image:
        repository: registry.example.com/acme/${chart}
        tag: v2.13.0
    `);
  }
  put('infra/docker/README.md', md`
    # Docker

    Images for local development. \`make dev\` uses these.
  `);
  put('infra/docker/compose.yaml', md`
    services:
      postgres:
        image: postgres:17
        ports: ["5432:5432"]
  `);
  return files;
}
