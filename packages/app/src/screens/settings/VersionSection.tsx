import { useState, type ReactNode } from 'react';
import {
  compareVersions,
  formatReleaseDate,
  fragmentGroups,
  parseReleaseNotes,
  releaseInline,
  type Release,
  type ReleaseInline,
} from '@gitedit/markdown/release-notes';
import { isAllowedExternalUrl } from '@gitedit/platform';
import { Button } from '@gitedit/ui';
import history from '../../../../../docs/RELEASE_NOTES.md?raw';
import { useServices } from '../../services/context';
import { isBetaVersion, SECTION_TITLES } from './model';
import { SettingsSectionFrame, useSettingsAction } from './rows';

// Settings is lazy. Both shells can read the exact history of their build offline (#183, #187).
const releases = parseReleaseNotes(history);
const pending = import.meta.glob<string>('../../../../../docs/changes/*.md', { query: '?raw', import: 'default', eager: true });

function historyFor(version: string): Release[] {
  const previous = releases.filter((r) => r.version !== null && compareVersions(r.version, version) <= 0);
  if (!isBetaVersion(version)) return previous;
  const groups = fragmentGroups(Object.fromEntries(Object.entries(pending).map(([path, text]) => [path.slice(path.lastIndexOf('/') + 1), text])));
  return [{ version, date: null, groups, summary: groups.length ? '' : 'This beta includes maintenance changes.' }, ...previous];
}

function Inline({ parts }: { readonly parts: ReleaseInline[] }): ReactNode {
  const { system } = useServices();
  const run = useSettingsAction();
  return parts.map((part, index) => {
    switch (part.kind) {
      case 'text':
        return part.text;
      case 'code':
        return <code key={index}>{part.text}</code>;
      case 'bold':
        return (
          <strong key={index}>
            <Inline parts={part.children} />
          </strong>
        );
      case 'link': {
        const label = <Inline key={index} parts={part.children} />;
        return isAllowedExternalUrl(part.href) ? (
          <a
            key={index}
            href={part.href}
            onClick={(event) => {
              event.preventDefault();
              run(system.openExternal(part.href));
            }}
          >
            {label}
          </a>
        ) : (
          label
        );
      }
    }
  });
}

/** Running version and the release history that shipped with this copy, independent of the desktop updater (#183). */
export function VersionSection() {
  const { app, system } = useServices();
  const version = app.info.version;
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [entries] = useState(() => historyFor(version));
  const copyVersion = async () => {
    try {
      await system.copyText(version);
      setCopy('copied');
    } catch {
      setCopy('failed');
    }
  };

  return (
    <SettingsSectionFrame id="version" title={SECTION_TITLES.version} lead="Include your version when reporting a problem.">
      <div className="ge-settings-version">
        <div>
          <span className="ge-settings-version__name">
            {app.info.name} {app.info.shell === 'web' ? 'for the web' : 'for desktop'}
          </span>
          <div className="ge-settings-version__number">{version}</div>
        </div>
        <Button size={32} icon={copy === 'copied' ? 'check' : 'copy'} hint="Press to copy the version number" onPress={copyVersion}>
          Copy version
        </Button>
      </div>
      <div role="status" className="ge-settings-version__message">
        {copy === 'copied' ? 'Version copied.' : copy === 'failed' ? 'Couldn’t copy the version. Select the number above and copy it manually.' : null}
      </div>
      <h3 id="release-notes-title" className="ge-settings-history-title">
        Release notes
      </h3>
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- keyboard users need to scroll this region independently in every browser. */}
      <div role="region" aria-labelledby="release-notes-title" className="ge-settings-history" tabIndex={0}>
        {entries.length === 0 ? <p>No release notes are available for this build.</p> : null}
        {entries.map((release) => (
          <article key={release.version} aria-label={`Version ${release.version}`}>
            <header>
              <h4>Version {release.version}</h4>
              {release.version === version ? <span className="ge-settings-tag">Current</span> : null}
              {release.date ? <time dateTime={release.date}>{formatReleaseDate(release.date)}</time> : null}
            </header>
            {release.summary ? (
              <p>
                <Inline parts={releaseInline(release.summary)} />
              </p>
            ) : null}
            {release.groups.map((group) => (
              <div key={group.title}>
                <h5>{group.title}</h5>
                <ul>
                  {group.items.map((item, index) => (
                    <li key={index}>
                      <Inline parts={releaseInline(item)} />
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </article>
        ))}
      </div>
    </SettingsSectionFrame>
  );
}
