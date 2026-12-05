import type { AiProviderView } from '../types';

/**
 * Whether a provider is on and set up, or about to be: its sign-in is being checked, or its runtime updated after a
 * GitEdit.md update (D-42). Without a model to use, the chat then waits for one (`no-model`) instead of asking the user
 * to set a provider up (`no-key`).
 */
export function providerSetUp(providers: readonly AiProviderView[]): boolean {
  return providers.some((p) => p.enabled && (p.ready || p.checking || p.updating));
}

/**
 * Why no model can be offered (FR-AI-29, D-42), for Default model in Settings and the chat: no provider is on; the
 * providers that are on are not set up yet (signed in, a key, an endpoint), being checked or updated; their models are
 * being listed; listing them failed; or every model is off.
 */
export function noModelsText(providers: readonly AiProviderView[]): string {
  const on = providers.filter((p) => p.enabled);
  if (on.length === 0) return 'Turn on a provider first';
  const ready = on.filter((p) => p.ready);
  if (ready.length === 0) {
    if (on.some((p) => p.checking)) return 'Checking your sign-in…';
    const updating = on.find((p) => p.updating);
    if (updating) return `Updating ${updating.name}…`;
    // What each one still needs (nothing for an account that can't run here; its line says why).
    const needOf = (p: AiProviderView) =>
      p.account ? (p.account.status === 'unavailable' ? null : 'sign in') : p.kind === 'openai' ? 'enter an endpoint' : 'add an API key';
    const needs = ['sign in', 'add an API key', 'enter an endpoint'].filter((need) => on.some((p) => needOf(p) === need));
    if (needs.length === 0) return 'The providers that are on can’t run on this computer';
    const text = needs.join(' or ');
    return `${text.charAt(0).toUpperCase()}${text.slice(1)} first`;
  }
  if (ready.some((p) => p.models === null && p.modelsError === null)) return 'Listing models…';
  const failed = ready.find((p) => p.modelsError !== null);
  if (failed) return `Couldn’t list the models of ${failed.name}: ${failed.modelsError}`;
  if (ready.some((p) => (p.models?.length ?? 0) > 0)) return 'Every model is off. Choose models for the chat first';
  return ready.length === 1 ? `${ready[0]!.name} offers no models` : 'The providers that are on offer no models';
}

/** {@link noModelsText} as a sentence of its own, for the chat. */
export function noModelsSentence(providers: readonly AiProviderView[]): string {
  const text = noModelsText(providers);
  return text.endsWith('…') ? text : `${text}.`;
}
