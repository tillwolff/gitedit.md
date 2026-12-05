# D-24: Railway Infrastructure as Code (`.railway/railway.ts`)

Status: Accepted; the GitHub source, push deploys and the bucket declaration are superseded by D-26 (`pnpm ship`
applies the file and creates the bucket) · Date: 2026-10-06 · Supersedes: the "Config as code" part of D-23

## Context

D-23 kept each service's Railway settings in `apps/<app>/railway.json` ("Config as Code"). Railway has deprecated
Config as Code: services that never used it cannot opt in after 2026-08-28, and existing files stop being read on
2026-12-01. The website service is new, so `railway.json` never applied to it. Railway's replacement is Infrastructure
as Code: one program per project, `.railway/railway.ts`, written with the `railway` npm SDK (`railway/iac`) and
planned and applied by the Railway CLI. The SDK only describes the project; the engine that diffs and applies it ships
in the CLI (5.42.1 or newer for SDK 3.12).

## Decision

- **One `.railway/railway.ts` for the GitEdit.md project.** Each deployable app is a `service()` built with its
  `apps/<app>/Dockerfile` from the repository root (D-22, D-23 unchanged), with its watch paths, health check and
  restart policy. Other resources the apps need (the downloads bucket, D-25) are declared in the same file, and
  services reach them through `ref()` variables, so no credential is written down anywhere.
- **The SDK stays outside the app workspace.** `.railway/` is its own pnpm root (`package.json`, `pnpm-lock.yaml`,
  `pnpm-workspace.yaml` with the same `minimumReleaseAge` as the root), installed with `pnpm --dir .railway install`.
  The root install, the build, the lint and type rules and the Docker images never load it; `.railway` is in
  `.dockerignore`.
- **A maintainer applies changes:** `railway config plan`, review, `railway config apply`. Pushes to `main` redeploy
  services as before; they do not apply `railway.ts`.
- Railway-generated domains are not part of IaC and are created in the dashboard; custom domains go in `domains`.

## Consequences

- All Railway settings for every app live in one reviewed file instead of per-service dashboard settings or
  per-app JSON files.
- Applying needs the Railway CLI and a login; `railway config pull` brings dashboard edits back into the file, and
  `plan` shows drift. Applying from CI later needs a project token and is a separate step.
- A new dependency (the `railway` SDK, which brings `tsx` and `esbuild`) exists for maintainers only; upgrading it
  is a change in `.railway/` and must keep matching the installed CLI.
