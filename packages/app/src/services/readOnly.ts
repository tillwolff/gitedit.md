import { useObservable, useServices } from './context';
import type { AppServices } from './types';

/**
 * Why the open repository cannot be changed here (`CurrentRepository.readOnlyReason`), or `null`: the web app's
 * repositories until it writes (D-60). Write actions (new page or diagram, rename, move, duplicate, convert, delete,
 * fixes) are left out while it is set, instead of failing with `READ_ONLY` when chosen.
 */
export function repositoryReadOnly(services: Pick<AppServices, 'repositories'>): string | null {
  return services.repositories.current.get()?.readOnlyReason ?? null;
}

/** {@link repositoryReadOnly} for a component: it renders again when another repository opens. */
export function useRepositoryReadOnly(): string | null {
  const services = useServices();
  return useObservable(services.repositories.current)?.readOnlyReason ?? null;
}
