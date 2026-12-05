import { Radio, RadioGroup } from '@gitedit/ui';
import type { WorkInProgressView } from '../../services/types';
import { wipLegend } from './names';

/**
 * The carry-over choice (BranchPicker.md §2 "Carry-over fieldset", FR-GIT-04): legend `You have 4 uncommitted
 * changes` (the open pages' edits are among them: they are on disk as they are made, D-36), radios `Take them to the
 * new branch` (carry, default) / `Stash them here and open the branch clean` (stash). Renders nothing without
 * uncommitted changes. `carryDisabled` (git cannot carry them) leaves only stashing.
 */
export function LocalChangesChoice({
  wip,
  value,
  onChange,
  carryDisabled,
  variant = 'band',
}: {
  readonly wip: WorkInProgressView | null | undefined;
  readonly value: 'carry' | 'stash';
  readonly onChange: (v: 'carry' | 'stash') => void;
  readonly carryDisabled?: boolean;
  /** `band`: the picker's grey band above the footer; `plain`: inside a dialog body. */
  readonly variant?: 'band' | 'plain';
}) {
  const legend = wipLegend(wip);
  if (!legend) return null;
  return (
    <div className={`ge-carry-choice ge-carry-choice--${variant}`} data-testid="local-changes-choice">
      <RadioGroup label={legend} value={value} onChange={(v) => onChange(v === 'stash' ? 'stash' : 'carry')} className="ge-carry-choice__group">
        <Radio value="carry" isDisabled={carryDisabled ?? false}>
          Take them to the new branch
        </Radio>
        <Radio value="stash">Stash them here and open the branch clean</Radio>
      </RadioGroup>
    </div>
  );
}
