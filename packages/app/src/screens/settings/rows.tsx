import { createContext, useContext, useId, type ReactNode } from 'react';
import { Switch } from '@gitedit/ui';
import { useObservable, useServices } from '../../services/context';
import type { UserSettings } from '../../services/types';

/**
 * Building blocks of the Settings sections (Settings board): a section with its h2 and lead, rows with a title, a
 * description and a control on the right, the "This computer" / "Shared in the repository" tags, and the hook that
 * applies changes at once (there is no Save step) and reports a change that could not be applied.
 */

/** Reports an error of a settings change to the screen (shown above the section). */
export const SettingsErrorContext = createContext<(err: unknown) => void>(() => {});

/** Runs a settings action and reports its failure to the screen. */
export function useSettingsAction(): (work: Promise<unknown>) => void {
  const report = useContext(SettingsErrorContext);
  return (work) => {
    work.catch(report);
  };
}

/** The user settings and `update` with failures reported to the screen. Pass whole sub-objects (`spellcheck`, `diff`). */
export function useUserSettings(): { readonly settings: UserSettings; readonly update: (patch: Partial<UserSettings>) => void } {
  const services = useServices();
  const settings = useObservable(services.settings.value);
  const run = useSettingsAction();
  return { settings, update: (patch) => run(services.settings.update(patch)) };
}

/** A section: `h2` (26/700) and its lead paragraph, labelled by the heading. */
export function SettingsSectionFrame({
  id,
  title,
  lead,
  children,
}: {
  readonly id: string;
  readonly title: string;
  readonly lead: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section aria-labelledby={`settings-h-${id}`} className="ge-settings-section" data-testid={`settings-section-${id}`}>
      <h2 id={`settings-h-${id}`} className="ge-settings-section__title">
        {title}
      </h2>
      <p className="ge-settings-section__lead">{lead}</p>
      {children}
    </section>
  );
}

/** "This computer" (kept in app data) or "Shared in the repository" (a file in the repository, committed). */
export function ScopeTag({ scope }: { readonly scope: 'computer' | 'repository' }) {
  return <span className="ge-settings-tag">{scope === 'computer' ? 'This computer' : 'Shared in the repository'}</span>;
}

export interface SettingRowProps {
  readonly title: string;
  /** Tag after the title (Checks rows). */
  readonly tag?: ReactNode;
  /** Description under the title (13/1.5). */
  readonly description?: ReactNode;
  /** Id for the description, so the control can point at it (`aria-describedby`). */
  readonly descriptionId?: string;
  /** The control on the right (switch, segmented control, select, button). */
  readonly control?: ReactNode;
  /** Content under the title line (language chips, the git path). */
  readonly children?: ReactNode;
}

/** One setting: 18px padding, a hairline between rows, text left and the control right (gap 32). */
export function SettingRow({ title, tag, description, descriptionId, control, children }: SettingRowProps) {
  return (
    <div className="ge-settings-row">
      <div className="ge-settings-row__main">
        <div className="ge-settings-row__text">
          {tag !== undefined ? (
            <div className="ge-settings-row__heading">
              <span className="ge-settings-row__title">{title}</span>
              {tag}
            </div>
          ) : (
            <div className="ge-settings-row__title">{title}</div>
          )}
          {description !== undefined ? (
            <div id={descriptionId} className="ge-settings-row__description">
              {description}
            </div>
          ) : null}
        </div>
        {control}
      </div>
      {children}
    </div>
  );
}

/** A row whose control is an on/off {@link Switch} named by the row title and described by the description. */
export function SwitchRow({
  title,
  tag,
  description,
  isSelected,
  onChange,
  isDisabled,
  children,
}: Omit<SettingRowProps, 'control' | 'descriptionId'> & {
  readonly isSelected: boolean;
  readonly onChange: (on: boolean) => void;
  readonly isDisabled?: boolean;
}) {
  const descriptionId = `${useId()}-description`;
  return (
    <SettingRow
      title={title}
      tag={tag}
      description={description}
      descriptionId={description !== undefined ? descriptionId : undefined}
      control={
        <Switch
          aria-label={title}
          {...(description !== undefined ? { 'aria-describedby': descriptionId } : {})}
          isSelected={isSelected}
          onChange={onChange}
          {...(isDisabled ? { isDisabled } : {})}
        />
      }
    >
      {children}
    </SettingRow>
  );
}

/** Inline file name or code in a description (Geist Mono 12, `--ge-text-strong`). */
export function Code({ children }: { readonly children: ReactNode }) {
  return <span className="ge-settings-code">{children}</span>;
}
