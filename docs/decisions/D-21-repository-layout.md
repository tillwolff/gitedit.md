# D-21: Repository layout

Status: Accepted · Date: 2026-10-05

## Context

D-20 made the repository a pnpm + Turborepo monorepo. The specs (`REQUIREMENTS.md`, `IMPLEMENTATION.md`) sat in the
repository root next to tooling config, ADRs had no home, and the Playwright suites lived in `packages/e2e` although
nothing imports them.

## Decision

The repository has three top-level areas:

- **`docs/`**: specifications (`docs/specs/`) and decision records (`docs/decisions/`). Not a workspace package.
- **`apps/`**: everything that is run, deployed or shipped rather than imported: the desktop app (`apps/desktop`),
  later the web shell and backend (`apps/web`, `apps/backend`), and the end-to-end suites that drive them
  (`apps/e2e`).
- **`packages/`**: reusable libraries consumed by apps or other packages (`@gitedit/*`). This includes
  `packages/app`, the one shared React app (D-04): the desktop renderer imports it and the future web shell will too;
  its `dev:web` harness is a development aid, not a shipped app.

Development helpers that are neither apps nor libraries stay in `tools/` (generators such as `tools/fixture-repo`)
and `scripts/` (root lifecycle scripts).

## Consequences

- `pnpm-workspace.yaml` (`apps/*`, `packages/*`) and the Vitest projects need no change when an app or package is
  added.
- Packages never depend on apps. Apps may depend on packages and, for test suites, on other apps (`apps/e2e` depends
  on `@gitedit/desktop`).
- `@playwright/test` is installed only in `apps/e2e`; package-level Playwright suites (`packages/ui/e2e`,
  `packages/editor/e2e`) run through it and import it from `apps/e2e/node_modules`.
