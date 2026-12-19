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

/** One replica in Amsterdam, next to the bucket; without it Railway picks us-west2. */
const AMSTERDAM = { 'europe-west4-drams3a': 1 };

/**
 * The web app of a channel (D-60, F55): the prebuilt static app (apps/web/Dockerfile), one service per channel, each on
 * its own origin so the beta keeps its own browser storage. `pnpm ship:web` (scripts/ship-web.mjs) deploys it.
 */
function webApp(name: string, relayName: string, sandboxName: string) {
  return service(name, {
    build: { builder: 'DOCKERFILE', dockerfilePath: 'Dockerfile' },
    deploy: { healthcheckPath: '/', healthcheckTimeout: 60, restartPolicyMaxRetries: 5 },
    regions: AMSTERDAM,
    // The channel's relay and sandbox origin, scheme and host only: apps/web's nginx.conf puts them into the CSP's
    // connect-src and frame-src.
    env: { RELAY_ORIGIN: webRelayOrigin(relayName), SANDBOX_ORIGIN: webSandboxOrigin(sandboxName) },
  });
}

/**
 * A web service's SANDBOX_ORIGIN: its channel's sandbox origin. `pnpm ship:web` saves it again on every deploy, as
 * {@link webRelayOrigin}.
 */
export function webSandboxOrigin(sandboxName: string): string {
  return `https://\${{${sandboxName}.RAILWAY_PUBLIC_DOMAIN}}`;
}

/**
 * The sandbox origin of each channel's web app (D-60; apps/web-sandbox/Dockerfile): the Mermaid sandbox, the Word and
 * PowerPoint viewer and draw.io on an origin of their own, which only that web app may frame (its generated domain; add
 * a custom domain of the web app to `origins` when one is set up: `pnpm ship:web` builds them into the pages too).
 */
export const SANDBOXES: Readonly<Record<string, { readonly web: string; readonly origins: readonly string[] }>> = {
  'web-sandbox': { web: 'web', origins: [] },
  'web-beta-sandbox': { web: 'web-beta', origins: [] },
};

/**
 * A sandbox's APP_ORIGINS (nginx's frame-ancestors, space-separated). `pnpm ship:web` saves it again on every deploy,
 * as {@link relayAllowedOrigins}.
 */
export function sandboxAppOrigins(name: string): string {
  const entry = SANDBOXES[name];
  if (entry === undefined) throw new Error(`No sandbox service ${name} in .railway/railway.ts`);
  return [`https://\${{${entry.web}.RAILWAY_PUBLIC_DOMAIN}}`, ...entry.origins].join(' ');
}

function webSandbox(name: string) {
  return service(name, {
    build: { builder: 'DOCKERFILE', dockerfilePath: 'Dockerfile' },
    deploy: { healthcheckPath: '/healthz', healthcheckTimeout: 60, restartPolicyMaxRetries: 5 },
    regions: AMSTERDAM,
    env: { APP_ORIGINS: sandboxAppOrigins(name) },
  });
}

/**
 * A web service's RELAY_ORIGIN: its channel's relay. `pnpm ship:web` saves it again on every deploy, for the same
 * reason as {@link relayAllowedOrigins}.
 */
export function webRelayOrigin(relayName: string): string {
  return `wss://\${{${relayName}.RAILWAY_PUBLIC_DOMAIN}}`;
}

/**
 * The encrypted relay of a channel (D-60, F54; apps/relay/Dockerfile): it accepts only pages of its channel's web app
 * (its generated domain; add a custom domain of the web app to `RELAYS` when one is set up), takes the client
 * address from Railway's proxy, and gets 75 seconds between SIGTERM and SIGKILL so a deploy lets a push finish
 * (RELAY_DRAIN_MS is 60 s). The other limits are the relay's defaults (apps/relay/src/relay.ts).
 */
/** The page origins each relay accepts besides its web service's generated domain (custom domains of the web app). */
export const RELAYS: Readonly<Record<string, { readonly web: string; readonly origins: readonly string[] }>> = {
  relay: { web: 'web', origins: [] },
  'relay-beta': { web: 'web-beta', origins: [] },
};

/**
 * A relay's RELAY_ALLOWED_ORIGINS. `pnpm ship:web` saves it again on every deploy: Railway resolves the reference when
 * the variable is saved, so one saved before the domain existed stays `https://`, also when the domain was made by hand.
 */
export function relayAllowedOrigins(name: string): string {
  const entry = RELAYS[name];
  if (entry === undefined) throw new Error(`No relay service ${name} in .railway/railway.ts`);
  return [`https://\${{${entry.web}.RAILWAY_PUBLIC_DOMAIN}}`, ...entry.origins].join(',');
}

function relay(name: string) {
  return service(name, {
    build: { builder: 'DOCKERFILE', dockerfilePath: 'Dockerfile' },
    // Restarted every time it stops, with no limit (F58 review, round 3, hardening): the relay exits on an error nothing
    // handled (apps/relay/src/crash.ts), and "on failure" gives up after its retries, leaving the web app without git.
    deploy: { healthcheckPath: '/healthz', healthcheckTimeout: 60, restartPolicyType: 'ALWAYS', drainingSeconds: 75 },
    regions: AMSTERDAM,
    env: {
      RELAY_ALLOWED_ORIGINS: relayAllowedOrigins(name),
      // The client address, which every limit counts by (round 3 review, R3-1). Railway's documentation names
      // X-Real-IP as the header with the client's address. That its edge overwrites a copy the client sends, and that
      // X-Forwarded-For may get another hop inside Railway's network (whose address every client would share), is
      // what Railway's staff say in their help forum, not documented: both are checked on the first beta deployment
      // (apps/relay/README.md, TODO).
      RELAY_CLIENT_ADDRESS_HEADER: 'x-real-ip',
      // Off by name: this file set '1' before, which may still be saved on the services, and the relay refuses to
      // start with both.
      RELAY_TRUST_PROXY: '0',
      RELAY_DRAIN_MS: '60000',
    },
  });
}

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
    regions: AMSTERDAM,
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

  // The web app and its relay, per channel (D-60). They stay empty (no deployment, no domain) until `pnpm ship:web`
  // deploys them, which the release workflows do only while the repository variable WEB_DEPLOY is `true`.
  const web = webApp('web', 'relay', 'web-sandbox');
  const webBeta = webApp('web-beta', 'relay-beta', 'web-beta-sandbox');
  const relayProduction = relay('relay');
  const relayBeta = relay('relay-beta');
  const sandboxProduction = webSandbox('web-sandbox');
  const sandboxBeta = webSandbox('web-beta-sandbox');

  return project('gitedit.md', { resources: [website, web, relayProduction, sandboxProduction, webBeta, relayBeta, sandboxBeta] });
});
