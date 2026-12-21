import { shortOid } from '@gitedit/text';
import { useEffect, useRef, useState } from 'react';
import { Dialog as AriaDialog, Heading, Modal as AriaModal, ModalOverlay } from 'react-aria-components';
import { diagramFormatOf } from '@gitedit/drawio';
import { attachDiagramZoom, formatZoom, type DiagramZoom } from '@gitedit/render/dom';
import { Button, Icon, IconButton, Spinner } from '@gitedit/ui';
import { setOverlay, useLocation } from '../router';
import { useCommand } from '../shell/CommandLayer';
import { useServices } from '../services/context';
import { useRepositoryReadOnly } from '../services/readOnly';
import type { RepoPath } from '../services/types';
import { useDiagramPicture } from '../diagrams/useDiagramPicture';
import { useWarmDiagramEditor } from '../diagrams/useWarmDiagramEditor';
import { openDiagramEditor } from './diagramStore';
import './DiagramEditor.css';
import './DiagramViewer.css';

/**
 * The read-only diagram viewer (`overlay=diagram-view`, `o.path`, optional `o.rev`; FR-DIO-05, FR-DIO-06): what a
 * click on a draw.io diagram in Read mode or in an old version opens. Same frame as the diagram editor, but nothing
 * can change: the picture ({@link useDiagramPicture}) fitted to the window, zoom and pan as in Mermaid figures
 * (`attachDiagramZoom`: Ctrl/Cmd + wheel, pinch, drag, `+` / `-` / `0`), and in the header zoom out, readout, zoom in,
 * Fit, **Edit diagram** (switches to the editor; working tree only, when draw.io is there; its hover or focus warms
 * the editor up, {@link useWarmDiagramEditor}) and Close (also Esc, Ctrl/Cmd+W, the scrim).
 */
export function DiagramViewerOverlay() {
  const { overlayParams } = useLocation();
  const path = overlayParams['path'];
  if (!path) return null;
  const rev = overlayParams['rev'] ?? null;
  return <DiagramViewer key={`${path}@${rev ?? ''}`} path={path} rev={rev} />;
}

interface Size {
  readonly width: number;
  readonly height: number;
}

function DiagramViewer({ path, rev }: { readonly path: RepoPath; readonly rev: string | null }) {
  const services = useServices();
  const picture = useDiagramPicture(path, rev);
  const warmEditor = useWarmDiagramEditor();
  const viewport = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<Size | null>(null);
  const [zoom, setZoom] = useState<DiagramZoom | null>(null);
  const [level, setLevel] = useState(1);
  const name = path.slice(path.lastIndexOf('/') + 1);
  // Not in a read-only repository (the web app's, D-60).
  const writable = useRepositoryReadOnly() === null;
  const canEdit = writable && rev === null && services.diagrams.editorBase !== null && diagramFormatOf(path) !== null;
  const url = picture.kind === 'image' ? picture.url : null;
  // Vector pictures may grow to fill the window; a PNG stops at its pixel size.
  const maxLevel = path.toLowerCase().endsWith('.png') ? 1 : 2;

  // Pan and zoom once the picture's size is known; fitted to the window.
  useEffect(() => {
    const vp = viewport.current;
    const content = canvas.current;
    if (!vp || !content || !size) return;
    // Focusable for the keyboard zoom (`+` / `-` / `0`, arrows), like Mermaid figures.
    vp.tabIndex = 0;
    const z = attachDiagramZoom(vp, content, { naturalSize: () => size });
    const off = z.level.subscribe(setLevel);
    z.fitToView({ margin: 32, maxLevel });
    setLevel(z.level.get());
    setZoom(z);
    return () => {
      off();
      z.dispose();
      vp.removeAttribute('tabindex');
      setZoom(null);
    };
  }, [size, maxLevel]);

  const close = () => setOverlay(null);
  useCommand({ id: 'diagramView.close', title: 'Close diagram viewer', keys: ['Mod+W'], priority: 300, run: close });

  const where = rev === null ? path : `${path} · version ${shortOid(rev)}`;
  return (
    <ModalOverlay className="ge-diagram-scrim" isOpen isDismissable onOpenChange={(open) => !open && close()}>
      <AriaModal className="ge-diagram-modal">
        <AriaDialog className="ge-diagram" aria-label={`Diagram: ${name}`} data-testid="diagram-viewer">
          <header className="ge-diagram__header">
            <Icon name="shapes" size={18} />
            <div className="ge-diagram__titles">
              <Heading slot="title" level={2} className="ge-diagram__title">
                {name}
              </Heading>
              <span className="ge-diagram__path" title={where}>
                {where}
              </span>
            </div>
            <div className="ge-diagram__state">
              <span className="ge-diagram-viewer__readonly">Read-only</span>
            </div>
            <div className="ge-diagram-viewer__zoom" role="toolbar" aria-label="Diagram zoom">
              <IconButton icon="minus" label="Zoom out" hint="Press to zoom out" isDisabled={!zoom} onPress={() => zoom?.zoomOut()} />
              <span className="ge-diagram-viewer__level" aria-live="polite" data-testid="diagram-viewer-level">
                {formatZoom(level)}
              </span>
              <IconButton icon="plus" label="Zoom in" hint="Press to zoom in" isDisabled={!zoom} onPress={() => zoom?.zoomIn()} />
              <IconButton
                icon="fit-corners"
                label="Fit to window"
                hint="Press to fit the diagram to the window"
                isDisabled={!zoom}
                onPress={() => zoom?.fitToView({ margin: 32, maxLevel })}
              />
            </div>
            <span className="ge-diagram-viewer__divider" aria-hidden="true" />
            {canEdit ? (
              <Button size={32} icon="shapes" hint={`Press to edit ${name}`} {...warmEditor} onPress={() => openDiagramEditor(path, { replace: true })}>
                Edit diagram
              </Button>
            ) : null}
            <Button size={32} onPress={close} hint="Press to close the diagram viewer">
              Close
            </Button>
          </header>
          <div className="ge-diagram__body">
            <div ref={viewport} className="ge-diagram-viewer__viewport" role="group" aria-label="Diagram, drag to pan, Ctrl + scroll to zoom">
              {url ? (
                <div
                  ref={canvas}
                  className={`ge-diagram-viewer__canvas${size ? '' : ' is-measuring'}`}
                  style={size ? { width: size.width, height: size.height } : undefined}
                >
                  <img
                    className="ge-diagram-viewer__image"
                    src={url}
                    alt={name}
                    draggable={false}
                    data-testid="diagram-viewer-image"
                    onLoad={(e) => {
                      const img = e.currentTarget;
                      const next = { width: img.naturalWidth, height: img.naturalHeight };
                      if (next.width > 0 && next.height > 0 && (next.width !== size?.width || next.height !== size?.height)) setSize(next);
                    }}
                  />
                </div>
              ) : null}
            </div>
            {picture.kind === 'rendering' ? (
              <div className="ge-diagram__message">
                <Spinner size={16} label="Rendering the diagram" />
                <span>Rendering the diagram…</span>
              </div>
            ) : picture.kind === 'failed' ? (
              <div className="ge-diagram__message" role="alert">
                {picture.message}
              </div>
            ) : picture.kind === 'not-diagram' ? (
              <div className="ge-diagram__message">This file is not a draw.io diagram.</div>
            ) : null}
          </div>
        </AriaDialog>
      </AriaModal>
    </ModalOverlay>
  );
}
