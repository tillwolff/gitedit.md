import { useId, useState } from 'react';
import { Button as AriaButton } from 'react-aria-components';
import type { FrontMatterView, PropertyView } from '@gitedit/render';
import { Icon, PropertyPill, withHint } from '@gitedit/ui';

/**
 * Front matter as properties (FR-MD-03, FR-AI-01; Main.md §2.4 item 1).
 *
 * Collapsed (the board): the ghost toggle "Properties" (chevron right), the first three pills (title and description
 * are not pills: the title is the H1) and "+n more".
 *
 * Expanded (not drawn; built in the same language): the chevron turns 90° like the tree chevron, the pills give way
 * to a panel listing every property, `title` and `description` included, in front-matter order. Panel: 1px
 * `#E8E8E8`, radius 12, rows 13px with the key in Geist Mono 11.5 `#6B6B6B` (the pill key style) in a 136px column;
 * lists render as small pills, `null` as a faint dash, objects as mono JSON. A front matter that does not parse shows
 * a warning line with the YAML line number (colour only for warnings).
 */
export function PropertiesRow({ frontMatter, defaultOpen = false }: { readonly frontMatter: FrontMatterView | null; readonly defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const panelId = useId();
  if (!frontMatter || (frontMatter.properties.length === 0 && !frontMatter.error)) return null;
  const shown = frontMatter.pills.slice(0, 3);
  const more = frontMatter.pills.length - shown.length;
  const error = frontMatter.error;
  return (
    <div className={`ge-props${open ? ' is-open' : ''}`}>
      <div className="ge-props__row">
        {withHint(
          <AriaButton className="ge-props__toggle" aria-expanded={open} aria-controls={open ? panelId : undefined} onPress={() => setOpen(!open)}>
            <Icon name="chevron-right" size={14} strokeWidth={2} className="ge-props__chevron" />
            Properties
          </AriaButton>,
          open ? 'Press to hide the properties' : 'Press to show all properties',
        )}
        {open
          ? null
          : shown.map((p) => (
              <PropertyPill key={p.key} name={p.key}>
                {p.display}
              </PropertyPill>
            ))}
        {!open && more > 0 ? <span className="ge-props__more">+{more} more</span> : null}
        {!open && error ? (
          <span className="ge-props__warning">
            <Icon name="alert-triangle" size={14} strokeWidth={1.9} />
            Front matter has an error
          </span>
        ) : null}
      </div>
      {open ? (
        <div id={panelId} className="ge-props__panel" role="region" aria-label="Properties">
          {frontMatter.properties.length ? (
            <dl className="ge-props__list">
              {frontMatter.properties.map((p) => (
                <div key={p.key} className="ge-props__item">
                  <dt className="ge-props__key">{p.key}</dt>
                  <dd className="ge-props__value">
                    <PropertyValue property={p} />
                  </dd>
                </div>
              ))}
            </dl>
          ) : null}
          {error ? (
            <p className="ge-props__error" role="note">
              <Icon name="alert-triangle" size={14} strokeWidth={1.9} />
              <span>
                Front matter line {error.line}: {error.message}
              </span>
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function PropertyValue({ property: p }: { readonly property: PropertyView }) {
  if (p.kind === 'list' && Array.isArray(p.value)) {
    if (p.value.length === 0) return <span className="ge-props__empty">—</span>;
    return (
      <span className="ge-props__chips">
        {p.value.map((v, i) => (
          <span key={i} className="ge-props__chip">
            {typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v)}
          </span>
        ))}
      </span>
    );
  }
  if (p.kind === 'null' || p.display === '') return <span className="ge-props__empty">—</span>;
  if (p.kind === 'object') return <code className="ge-props__json">{p.display}</code>;
  return <span>{p.display}</span>;
}
