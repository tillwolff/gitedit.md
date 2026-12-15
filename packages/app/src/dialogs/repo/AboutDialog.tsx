import { useState } from 'react';
import { Button, DialogBody, DialogFooter, DialogHeader, Logo, Modal, TextLink } from '@gitedit/ui';
import { useObservable, useQuery, useServices } from '../../services/context';
import type { AboutInfo } from '../../services/types';
import './repo-dialogs.css';

/** The privacy policy on the website (apps/website/privacy.html): what the app and the website send, and to whom. */
export const PRIVACY_URL = 'https://gitedit.md/privacy';
/** GitEdit.md's source code (AGPL-3.0-only, D-46): Help / About links it, as the licence's section 5(d) asks. */
export const SOURCE_URL = 'https://github.com/tillwolff/gitedit.md';

/**
 * The source code of the running version: the commit's tree when the build knows it (the web app, `WebShellService
 * .sourceCommit`, AGPL-3.0 section 13), otherwise the repository.
 */
export function sourceUrl(commit: string | undefined): string {
  return commit && /^[0-9a-f]{40}$/.test(commit) ? `${SOURCE_URL}/tree/${commit}` : SOURCE_URL;
}
/** The licence text on gnu.org; the desktop app also ships it (resources/licenses/LICENSE.txt). */
export const LICENSE_URL = 'https://www.gnu.org/licenses/agpl-3.0.html';
/**
 * Where the web app serves the licence texts of what it includes (apps/web/third-party.ts writes them, F58), on its own
 * origin: a link, not `openExternal`, so it also opens from a local preview.
 */
export const WEB_NOTICES_PATH = '/licenses/THIRD-PARTY-NOTICES.txt';
/** As in electron-builder.yml `copyright`. */
export const COPYRIGHT = 'Copyright © 2026 Till Wolff and GitEdit.md contributors.';

const OS_LABEL = { win: 'Windows', mac: 'macOS', linux: 'Linux', other: 'Other' } as const;

/**
 * Help / About (Welcome "Help"; not designed, built from the dialog styles): app version, component versions, the git
 * in use, and the credits of what the app borrows (bundled libraries, the GitHub Copilot icon), from
 * `app.attributions()`. The GitEdit.md mark is our own (logo proposal 18, D-44), so it needs no credit.
 * "License" holds AGPL-3.0's "Appropriate Legal Notices" (section 5(d), D-46): the copyright, that there is no
 * warranty, that the app may be shared under the licence, where to read it, and a link to the source code.
 * "Copy details" puts the version lines on the clipboard for bug reports (NFR-08: nothing is sent anywhere).
 */
export function AboutDialog({ onClose }: { readonly onClose: () => void }) {
  const services = useServices();
  const info = services.app.info;
  const about = useQuery<AboutInfo | null>(() => (services.app.about ? services.app.about() : Promise.resolve(null)), []);
  const attributions = useQuery(() => services.app.attributions(), []);
  const gitState = useObservable(services.git.state);
  const [copied, setCopied] = useState(false);
  const web = info.shell === 'web';
  const commit = services.app.web?.sourceCommit;

  const details = about.status === 'ready' ? about.value : null;
  const gitVersion = details?.git?.version ?? gitState?.caps.version ?? null;
  const gitLabel =
    about.status === 'loading' && !gitVersion
      ? 'Checking…'
      : gitVersion
        ? gitVersion
        : details && details.git === null
          ? 'Not found'
          : 'Detected when a repository opens';
  const rows: { readonly name: string; readonly value: string; readonly mono?: boolean }[] = [
    { name: 'Version', value: info.version, mono: true },
    ...(details?.versions ?? []).map((v) => ({ name: v.name, value: v.version, mono: true })),
    // The web app has no git program: its git (isomorphic-git in the browser) is one of `versions`.
    ...(web ? [] : [{ name: 'Git', value: gitLabel, mono: gitVersion !== null }]),
    ...(details?.git?.path ? [{ name: 'Git path', value: details.git.path, mono: true }] : []),
    { name: 'System', value: `${OS_LABEL[info.os]} · ${info.shell === 'desktop' ? 'desktop app' : info.shell === 'web' ? 'web app' : 'demo data'}` },
    ...(commit ? [{ name: 'Source', value: commit.slice(0, 12), mono: true }] : []),
  ];

  const copy = async () => {
    await services.system.copyText([`${info.name} ${info.version}`, ...rows.slice(1).map((r) => `${r.name}: ${r.value}`)].join('\n'));
    setCopied(true);
  };

  return (
    <Modal isOpen width={500} top={110} onOpenChange={(open) => !open && onClose()}>
      <DialogHeader title="About GitEdit.md" />
      <DialogBody>
        <div className="ge-about__brand">
          <Logo size={48} />
          <p className="ge-about__tagline">Docs that live in git.</p>
        </div>
        <dl className="ge-about__facts">
          {rows.map((r) => (
            <div key={r.name} className="ge-about__fact">
              <dt>{r.name}</dt>
              <dd className={r.mono ? 'ge-about__mono' : undefined}>{r.value}</dd>
            </div>
          ))}
        </dl>
        {!web && details && (details.git === null || !details.git.supported) ? (
          <p role="alert" className="ge-about__warning">
            GitEdit.md needs git 2.39 or newer. Install git or set its path in Settings.
          </p>
        ) : null}
        <section aria-labelledby="about-license" className="ge-about__credits">
          <h3 id="about-license">License</h3>
          <p>
            {COPYRIGHT} GitEdit.md is free software: you can share and change it under the GNU Affero General Public License, version 3 only. It comes with no
            warranty.{' '}
            {web ? (
              commit ? (
                'The source code below is the code of exactly this version.'
              ) : null
            ) : (
              <>
                A copy of the license ships with the app (<span className="ge-about__mono">resources/licenses/LICENSE.txt</span>).
              </>
            )}
          </p>
          <p>
            <TextLink hint="Press to open the source code in your browser" onPress={() => void services.system.openExternal(sourceUrl(commit))}>
              Source code
            </TextLink>
            {' · '}
            <TextLink hint="Press to open the license in your browser" onPress={() => void services.system.openExternal(LICENSE_URL)}>
              AGPL-3.0-only
            </TextLink>
          </p>
        </section>
        <section aria-labelledby="about-credits" className="ge-about__credits">
          <h3 id="about-credits">Credits</h3>
          {attributions.status === 'ready'
            ? attributions.value.map((a) => (
                <p key={a.subject}>
                  {a.text}
                  {a.url ? (
                    <>
                      {' '}
                      <TextLink hint="Press to open the license in your browser" onPress={() => void services.system.openExternal(a.url!)}>
                        {a.license}
                      </TextLink>
                    </>
                  ) : null}
                </p>
              ))
            : null}
          {web ? (
            <p>
              The license texts of the open source software GitEdit.md includes are in its{' '}
              <TextLink href={WEB_NOTICES_PATH} target="_blank" rel="noopener noreferrer" hint="Press to open the license texts in a new tab">
                third-party notices
              </TextLink>
              .
            </p>
          ) : (
            <p>
              The license texts of the open source software GitEdit.md includes ship with the app, in its{' '}
              <span className="ge-about__mono">resources/licenses</span> folder (THIRD-PARTY-NOTICES.txt).
            </p>
          )}
          <p>
            Local-first. No telemetry. Pages leave this computer only when you push or use AI.{' '}
            <TextLink hint="Press to open the privacy policy in your browser" onPress={() => void services.system.openExternal(PRIVACY_URL)}>
              Privacy policy
            </TextLink>
          </p>
        </section>
      </DialogBody>
      <DialogFooter start={copied ? <span role="status">Copied to the clipboard.</span> : undefined}>
        <Button size={36} onPress={() => void copy()}>
          Copy details
        </Button>
        <Button size={36} variant="primary" autoFocus onPress={onClose}>
          Close
        </Button>
      </DialogFooter>
    </Modal>
  );
}
