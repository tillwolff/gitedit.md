import { modelDisplayName, modelRefKey, type ModelRef, type ProviderKind } from '@gitedit/ai';
import type { IconName, SelectOption } from '@gitedit/ui';
import type { AiModelOption } from '../services/types';

/**
 * The AI providers in the UI (D-42): their marks, and the model options of the pickers (next to the message box, the
 * default model in Settings). A model shows its provider's mark only when another provider that is set up offers the
 * same model, so the picker stays plain until there is something to tell apart.
 */
export const PROVIDER_MARKS: Readonly<Record<ProviderKind, IconName>> = {
  anthropic: 'brand-anthropic',
  claude: 'brand-anthropic',
  copilot: 'brand-copilot',
  codex: 'terminal',
  openai: 'plug',
};

/** A picker key for a model with its provider (`copilot:gpt-6`), the key of the per-model settings too. */
export { modelRefKey as modelKey, modelRefOfKey } from '@gitedit/ai';

/**
 * The options of a model picker: every model on offer, the provider's mark on models more than one provider offers,
 * listed under their provider's name when several providers are on, and the current model first when it is not on
 * offer (its provider is off, or its list did not arrive yet).
 */
export function modelSelectOptions(options: readonly AiModelOption[], current: ModelRef | null, currentName?: string): SelectOption[] {
  // With models of more than one provider, each provider's models are listed under its name.
  const grouped = new Set(options.map((o) => o.ref.provider)).size > 1;
  const out: SelectOption[] = options.map((o) => ({
    id: modelRefKey(o.ref),
    label: o.name,
    ...(o.shared ? { mark: PROVIDER_MARKS[o.ref.provider], markLabel: o.providerName } : {}),
    ...(grouped ? { section: o.providerName } : {}),
  }));
  if (current && current.id && !out.some((o) => o.id === modelRefKey(current)))
    out.unshift({ id: modelRefKey(current), label: currentName || modelDisplayName(current.id), ...(grouped ? { section: 'Not available now' } : {}) });
  return out;
}
