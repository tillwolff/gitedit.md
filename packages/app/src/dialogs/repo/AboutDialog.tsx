import { useState } from 'react';
import { Button, DialogBody, DialogFooter, DialogHeader, Logo, Modal, TextLink } from '@gitedit/ui';
import { useObservable, useQuery, useServices } from '../../services/context';
import type { AboutInfo } from '../../services/types';
import './repo-dialogs.css';

/** The privacy policy on the website (apps/website/privacy.html): what the app and the website send, and to whom. */
export const PRIVACY_URL = 'https://gitedit.md/privacy';

const OS_LABEL = { win: 'Windows', mac: 'macOS', linux: 'Linux', other: 'Other' } as const;

/**
 * Help / About (Welcome "Help"; not designed, built from the dialog styles): app version, component versions, the git
 * in use, and the credits of what the app borrows (bundled libraries, the GitHub Copilot icon), from
 * `app.attributions()`. The GitEdit.md mark is our own (logo proposal 18, D-44), so it needs no credit.
 * "Copy details" puts the version lines on the clipboard for bug reports (NFR-08: nothing is sent anywhere).
 */
export function AboutDialog({ onClose }: { readonly onClose: () => void }) {
  const services = useServices();
  const info = services.app.info;
  const about = useQuery<AboutInfo | null>(() => (services.app.about ? services.app.about() : Promise.resolve(null)), []);
  const attributions = useQuery(() => services.app.attributions(), []);
  const gitState = useObservable(services.git.state);
  const [copied, setCopied] = useState(false);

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
    { name: 'Git', value: gitLabel, mono: gitVersion !== null },
    ...(details?.git?.path ? [{ name: 'Git path', value: details.git.path, mono: true }] : []),
    { name: 'System', value: `${OS_LABEL[info.os]} · ${info.shell === 'desktop' ? 'desktop app' : info.shell === 'web' ? 'web app' : 'demo data'}` },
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
        {details && (details.git === null || !details.git.supported) ? (
          <p role="alert" className="ge-about__warning">
            GitEdit.md needs git 2.39 or newer. Install git or set its path in Settings.
          </p>
        ) : null}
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
          <p>
            The license texts of the open source software GitEdit.md includes ship with the app, in its{' '}
            <span className="ge-about__mono">resources/licenses</span> folder (THIRD-PARTY-NOTICES.txt).
          </p>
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
