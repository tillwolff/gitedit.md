import { useState } from 'react';
import { Banner, Button } from '@gitedit/ui';
import { useServices } from '../services/context';
import { useRepositoryReadOnly } from '../services/readOnly';
import type { RepoPath } from '../services/types';
import { conversionFormat } from '../services/diagramRendering';
import { convertPlainDiagram } from './actions';

/**
 * FR-DIO-06 hint on a page that shows plain `.drawio` files (not designed; follows the page notices): GitEdit renders
 * them, but GitHub and other Markdown viewers cannot. One click converts them to `.drawio.svg` (or the configured
 * `.drawio.png`) and updates the links ({@link convertPlainDiagram}; the toast offers Undo). Several files convert
 * one after the other.
 */
export function PlainDiagramsBanner({ paths }: { readonly paths: readonly RepoPath[] }) {
  const services = useServices();
  const [busy, setBusy] = useState(false);
  if (paths.length === 0) return null;
  const ext = `.${conversionFormat(services.diagrams.defaultFormat())}`;
  const name = (p: RepoPath) => p.slice(p.lastIndexOf('/') + 1);
  // Converting writes files: not in a read-only repository (the web app's, D-60).
  const writable = useRepositoryReadOnly() === null;
  const canConvert = writable && services.diagrams.editorBase !== null;
  const convert = async () => {
    setBusy(true);
    try {
      for (const p of paths) {
        const r = await convertPlainDiagram(services, p);
        if (!r || r.status !== 'applied') break;
      }
    } finally {
      setBusy(false);
    }
  };
  const one = paths.length === 1;
  return (
    <Banner
      role="status"
      icon="shapes"
      title={one ? `${name(paths[0]!)} is a plain .drawio file.` : `${paths.length} diagrams on this page are plain .drawio files.`}
      actions={
        canConvert ? (
          <Button
            size={30}
            variant="primary"
            isDisabled={busy}
            onPress={() => void convert()}
            hint={`Press to convert ${one ? name(paths[0]!) : 'them'} to ${ext} and update the links`}
          >
            {busy ? 'Converting…' : `Convert to ${ext}`}
          </Button>
        ) : undefined
      }
    >
      {`GitEdit renders ${one ? 'it' : 'them'} here, but GitHub and other Markdown viewers show no picture. A ${ext} file shows everywhere and stays editable.`}
    </Banner>
  );
}
