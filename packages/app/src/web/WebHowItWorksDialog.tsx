import { Button, DialogBody, DialogFooter, DialogHeader, Icon, Modal, TextLink } from '@gitedit/ui';
import { useServices } from '../services/context';
import { PRIVACY_URL, sourceUrl } from '../dialogs/repo/AboutDialog';
import './web.css';

/**
 * How GitEdit.md works in your browser (WebHowItWorks board, 640 wide; from the start page's "How this works"): the
 * tab, our relay and the git host, and what each of them sees (D-60: TLS runs in the tab, the relay passes on bytes it
 * cannot read). Links to the source code and the privacy policy.
 */
export function WebHowItWorksDialog({ onClose }: { readonly onClose: () => void }) {
  const services = useServices();
  const open = (url: string) => void services.system.openExternal(url).catch(() => {});
  return (
    <Modal
      isOpen
      width={640}
      top={72}
      onOpenChange={(isOpen) => {
        if (!isOpen) onClose();
      }}
    >
      <DialogHeader title="How GitEdit.md works in your browser" onClose={onClose} />
      <DialogBody>
        <div className="ge-how">
          <figure className="ge-how__figure" aria-label="Your browser talks to your git host through our relay, which only passes on encrypted bytes">
            <div className="ge-how__box">
              <span className="ge-how__box-title">This browser tab</span>
              <span>The app, your repository and your sign-in. Encrypts and decrypts.</span>
            </div>
            <span className="ge-how__arrow" aria-hidden="true">
              <Icon name="lock" size={14} strokeWidth={1.9} />
              <Icon name="arrow-long" size={20} strokeWidth={1.6} />
            </span>
            <div className="ge-how__box ge-how__box--relay">
              <span className="ge-how__box-title">Our relay</span>
              <span>Passes on encrypted bytes it can’t read.</span>
            </div>
            <span className="ge-how__arrow" aria-hidden="true">
              <Icon name="lock" size={14} strokeWidth={1.9} />
              <Icon name="arrow-long" size={20} strokeWidth={1.6} />
            </span>
            <div className="ge-how__box">
              <span className="ge-how__box-title">Your git host</span>
              <span>GitHub, GitLab or your own server.</span>
            </div>
          </figure>
          <div className="ge-how__sections">
            <section>
              <h3>Your files stay with you and your git host</h3>
              <p>
                GitEdit.md runs in this tab. Repositories are kept in this browser’s storage and go only to your git host when you push. Pull requests go
                straight to GitHub.
              </p>
            </section>
            <section>
              <h3>Your git actions are encrypted</h3>
              <p>
                Browsers can’t reach git hosts directly, so the app connects through our relay. The encryption happens in this tab, so the relay only passes on
                bytes it can’t read.
              </p>
            </section>
            <section>
              <h3>What the relay sees for a moment</h3>
              <p>
                Your IP address and which git host you use. It stores neither and keeps only a count of connections per address, for about an hour. Like any
                website, our hosting logs your IP address for a while.
              </p>
            </section>
            <section>
              <h3>No GitEdit account</h3>
              <p>You sign in to your git host only. Your sign-in is encrypted and kept in this browser.</p>
            </section>
          </div>
        </div>
      </DialogBody>
      <DialogFooter
        start={
          <span className="ge-how__links">
            <TextLink hint="Press to open the source code on GitHub" onPress={() => open(sourceUrl(services.app.web?.sourceCommit))}>
              Source code
            </TextLink>
            <TextLink hint="Press to open the privacy policy on the website" onPress={() => open(PRIVACY_URL)}>
              Privacy policy
            </TextLink>
          </span>
        }
      >
        <Button variant="primary" size={36} onPress={onClose}>
          Done
        </Button>
      </DialogFooter>
    </Modal>
  );
}
