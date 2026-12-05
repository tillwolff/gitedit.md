import { defineRailway, project, service } from 'railway/iac';

/**
 * The GitEdit.md Railway project as Infrastructure as Code (D-24): one `service()` per deployable app in `apps/`.
 *
 * `pnpm ship` (scripts/ship.mjs, D-26) applies this file whenever `railway config plan` shows changes, then deploys,
 * on GitHub Actions (D-47) or from a maintainer's machine. No service has a source: pushes deploy nothing by
 * themselves, and every deployment is a `railway up` of a folder `pnpm ship` prepared. Generated `*.up.railway.app` domains are not part of IaC (`pnpm ship`
 * creates one when the service has none); custom domains go in `domains`.
 *
 * The installers bucket (D-25) is not declared here: the IaC engine of Railway CLI 5.63 creates buckets without
 * deploying them into the environment, so `pnpm ship` creates it with `railway bucket create` when it is missing.
 * Services reach it by name through reference variables (`${{installers.BUCKET}}`); the name is `BUCKET` in
 * scripts/ship.mjs.
 */

/** This file owns only what it declares, so the bucket `pnpm ship` creates is left alone (not planned for deletion). */
export const partial = 'gitedit';

/** A variable of the `installers` bucket, resolved by Railway at deploy time. */
const installers = (name: 'BUCKET' | 'ENDPOINT' | 'REGION' | 'ACCESS_KEY_ID' | 'SECRET_ACCESS_KEY') => `\${{installers.${name}}}`;

export default defineRailway(() => {
  /** Landing page (apps/website): static files plus `/download/<platform>` redirects into the bucket (D-25, NFR-07). */
  const website = service('website', {
    // The uploaded folder holds the Dockerfile at its root, next to the prebuilt dist/ (apps/website/Dockerfile).
    build: { builder: 'DOCKERFILE', dockerfilePath: 'Dockerfile' },
    // Railway's default restart policy (on failure) applies; it reads back as unset, so it is not repeated here.
    deploy: {
      healthcheckPath: '/',
      healthcheckTimeout: 60,
      restartPolicyMaxRetries: 5,
    },
    // One replica in Amsterdam, next to the bucket; without it Railway picks us-west2.
    regions: { 'europe-west4-drams3a': 1 },
    // Runtime only: nginx passes these to the njs download handler (apps/website/nginx/download.js). The Dockerfile
    // declares no build args, so they never end up in the image.
    env: {
      DOWNLOADS_BUCKET: installers('BUCKET'),
      DOWNLOADS_ENDPOINT: installers('ENDPOINT'),
      DOWNLOADS_REGION: installers('REGION'),
      DOWNLOADS_ACCESS_KEY_ID: installers('ACCESS_KEY_ID'),
      DOWNLOADS_SECRET_ACCESS_KEY: installers('SECRET_ACCESS_KEY'),
    },
  });

  return project('gitedit.md', { resources: [website] });
});
