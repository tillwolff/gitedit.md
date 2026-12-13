import { useRef, useState, type ReactNode, type RefObject } from 'react';
import { Dialog } from 'react-aria-components';
import { Button, Icon, Popover, TextLink } from '@gitedit/ui';
import { useServices } from '../services/context';
import { DESKTOP_DOWNLOAD_URL, DESKTOP_INVITES, type DesktopFeature } from './invites';
import './web.css';

/** Whether the app runs as the web app (apps/web), which leaves the AI features to the desktop app. */
export function useIsWeb(): boolean {
  return useServices().app.info.shell === 'web';
}

/** The invitation itself (WebDesktopInvite board, 360 wide): what the desktop app does here, and how to get it. */
export function DesktopInviteCard({ feature }: { readonly feature: DesktopFeature }) {
  const services = useServices();
  const copy = DESKTOP_INVITES[feature];
  const titleId = `ge-invite-${feature}-title`;
  return (
    <Dialog aria-labelledby={titleId} className="ge-invite" data-testid={`desktop-invite-${feature}`}>
      <span className="ge-invite__chip">
        <Icon name="monitor" size={12} strokeWidth={2} />
        Desktop app
      </span>
      <div className="ge-invite__text">
        <h2 id={titleId} className="ge-invite__title">
          {copy.title}
        </h2>
        <p className="ge-invite__body">{copy.body}</p>
      </div>
      <div className="ge-invite__actions">
        <Button
          variant="primary"
          size={32}
          hint="Press to open the downloads on the website"
          onPress={() => void services.system.openExternal(DESKTOP_DOWNLOAD_URL)}
        >
          Get the desktop app
        </Button>
        <TextLink hint="Press to open the page on the website" onPress={() => void services.system.openExternal(copy.moreUrl)}>
          {copy.more}
        </TextLink>
      </div>
    </Dialog>
  );
}

/** The invitation as a popover under its trigger (`triggerRef`). */
export function DesktopInvitePopover({
  feature,
  triggerRef,
  isOpen,
  onOpenChange,
}: {
  readonly feature: DesktopFeature;
  readonly triggerRef: RefObject<Element | null>;
  readonly isOpen: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <Popover isOpen={isOpen} onOpenChange={onOpenChange} triggerRef={triggerRef} placement="bottom end" offset={8} className="ge-invite-pop">
      <DesktopInviteCard feature={feature} />
    </Popover>
  );
}

/**
 * A control that opens the invitation for `feature` (`children` renders the control with the press handler), for the
 * places where the desktop app has a button the web app does not.
 */
export function DesktopInviteTrigger({ feature, children }: { readonly feature: DesktopFeature; readonly children: (open: () => void) => ReactNode }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <span ref={anchor} className="ge-invite-anchor">
        {children(() => setOpen(true))}
      </span>
      <DesktopInvitePopover feature={feature} triggerRef={anchor} isOpen={open} onOpenChange={setOpen} />
    </>
  );
}
