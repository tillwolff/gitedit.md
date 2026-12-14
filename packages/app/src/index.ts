/**
 * @gitedit/app — the one shared React app (D-04): router, screens, overlays, shell, and the AppServices contract
 * (`@gitedit/app/services`). Implementations: `@gitedit/app/services/mock`, `@gitedit/app/services/real`.
 *
 * Requirement IDs: every screen-level FR (see README ownership map), FR-UX-03 (themes), NFR-11 (a11y).
 */
export { App } from './App';
export * from './router';
export { useUiStore, type UiState } from './store';
export { requestOpenRepository } from './openRequest';
export { trustedHtml, trustedWorkerUrl } from './lib/trusted';
export { WEB_REPOS_ROOT, webRepoFolder, webRepoHost } from './web/repoFolders';
