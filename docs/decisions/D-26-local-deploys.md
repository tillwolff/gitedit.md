# D-26: Deploys run from a maintainer's machine (`pnpm ship`)

Status: Accepted, amended by D-41 (release channels) and D-47 (deploys run on GitHub Actions; this machine is the
fallback) · Date: 2026-10-07 · Supersedes: D-22 in part (how the website image is built), D-23 and D-24 in
part (push deploys), D-25 in part (manual uploads)

## Context

A deployment has to ship the whole monorepo: the desktop installers and the website that links them, in matching
versions. Until now the two were separate: Railway rebuilt the website from GitHub on every push to `main` (D-23,
D-24), while the installers had to be built locally and uploaded by hand in the bucket's file explorer (D-25). There
is no CI yet, and for now there should be none: builds and deploys run on a maintainer's machine.

What constrains the design:

- The installers cannot be built on Railway. electron-builder needs the target OS (or wine, which failed in Railway's
  builder with `Exec format error`), and the Windows installer alone is about 225 MB (x64 and arm64 in one file).
- `railway up` uploads at most about 45 MB, so the installers cannot travel inside the website image either, and a
  repository upload would approach the limit as the repository grows.
- Railway buckets are private and have free egress; service egress is billed. Serving installers from the website
  container would pay for every download.

Requirements touched: NFR-07 (TLS, security headers), NFR-08 (no third-party requests from the page).

## Decision

- **One command deploys everything: `pnpm ship`** (`scripts/ship.mjs`). It runs the checks (typecheck, lint, tests),
  creates the bucket if it is missing, applies `.railway/railway.ts` when `railway config plan` shows changes (D-24;
  destructive changes stop it), builds the desktop installers for the machine's OS, uploads them to the private bucket
  (D-25), builds the website, deploys it with `railway up` and smoke-tests the result (page versions, every uploaded `/download/<platform>`). `--dry-run`
  does everything that does not change Railway.
- **Uploads are automatic.** The script gets the bucket's S3 credentials from `railway bucket credentials` and
  uploads with presigned PUT URLs from the same `presign()` that signs the download redirects (D-25), so there is no
  new dependency. The electron-builder artifact names equal the bucket keys.
- **The bucket keeps a manifest, `downloads.json`**: version, size, SHA-256, commit and upload time per platform. A
  deploy replaces only the platforms it built, so builds uploaded from other machines (macOS, Linux) stay listed.
  (Since D-31 the manifest lists every version and a deploy adds to it.)
- **The page is built with that manifest** (`VITE_DOWNLOADS`): every published build shows its version and size, every
  other platform says "Coming soon" instead of linking a file that is not there.
- **The website image serves a prebuilt site.** `apps/website/Dockerfile` copies `dist/` (built locally) and the nginx
  files into `nginx-unprivileged`; the script stages exactly those files in a temporary folder and uploads only that.
  This replaces D-22's "built from the repository root, multi-stage" for the website; the image is otherwise unchanged
  (non-root nginx, `$PORT`, headers, njs redirects).
- **The bucket is created by the script, not by IaC.** The IaC engine of Railway CLI 5.63 creates buckets without
  deploying them into the environment (the bucket then cannot be used, renamed or deleted from the CLI). `pnpm ship`
  creates the bucket `installers` with `railway bucket create` when it is missing; `railway.ts` declares only the
  service, as the named partial `gitedit` so it does not plan to delete the bucket, and references the bucket by name
  (`${{installers.BUCKET}}`, ...). Railway resolves such a reference when the variable is saved, so the bucket is
  created before IaC writes the variables. The bucket of D-25 is renamed from `downloads` to `installers` because an
  undeployed IaC bucket still holds that name.
- **No push deploys.** The Railway service has no source (`railway.ts` declares none): pushing to GitHub deploys
  nothing, and nothing else can replace what `pnpm ship` deployed.

## Consequences

- A deploy needs a maintainer's machine with the Railway CLI, a login and a linked project; it takes as long as the
  checks, the installer build and the upload take. Railway shows the version and commit of each deployment in its
  message.
- One machine builds one OS. A Windows machine publishes the Windows installer; macOS and Linux builds have to be
  shipped from a Mac and a Linux machine (or VM), and stay "Coming soon" until then. Signing and notarization (Q-03)
  are still open; the Windows installer is unsigned.
- What is deployed is the working tree, not a commit: the script warns about uncommitted changes and records the
  commit in the manifest and the deployment message.
- Moving to CI later means running the same script there with a Railway project token, one runner per OS for the
  installers; nothing in the image or on Railway depends on where the script runs.
- The repository root no longer has a `.dockerignore`; `apps/website/.dockerignore` admits only the image's
  inputs. Backends built from the repository root later (D-22) bring their own.
