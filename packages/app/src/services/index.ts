/**
 * `@gitedit/app/services` — the AppServices contract (types.ts), React integration, error guides and formatting.
 * Implementations: `@gitedit/app/services/mock` and `@gitedit/app/services/real`.
 */
export * from './types';
export * from './errors';
export * from './format';
export { ServicesProvider, useServices, useObservable, useQuery, type QueryState } from './context';
