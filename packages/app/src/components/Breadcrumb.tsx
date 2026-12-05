import { Fragment, type MouseEvent } from 'react';
import type { BreadcrumbItem } from '../services/types';
import { formatLocation, navigate, type Route } from '../router';

/**
 * Page header breadcrumb (FR-TREE-13, Main.md §2.2 item 1): `<nav aria-label="Breadcrumb">`, 13px `#595959`, gap 8,
 * "/" separators `#BDBDBD` (`aria-hidden`), the current item `#0A0A0A` 500 with `aria-current="page"`. Long trails
 * truncate with an ellipsis; the full label is in the tooltip.
 *
 * Targets: `home` and `folderpage` crumbs open their page (`docs/README.md`), `folder` crumbs open the plain folder
 * index (Folder board), `page` crumbs open the page in Read mode. Links carry real `#/…` hrefs (copyable, keyboard
 * friendly) and navigate in-app on click.
 */
export function Breadcrumb({ items, onNavigate }: { readonly items: readonly BreadcrumbItem[]; readonly onNavigate?: (route: Route) => void }) {
  return (
    <nav aria-label="Breadcrumb" className="ge-crumbs">
      <ol>
        {items.map((b, i) => {
          const route = crumbRoute(b);
          const go = (e: MouseEvent<HTMLAnchorElement>) => {
            if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
            e.preventDefault();
            if (onNavigate) onNavigate(route);
            else navigate(route);
          };
          return (
            <Fragment key={`${b.path}#${i}`}>
              {i > 0 ? (
                <li aria-hidden="true" className="ge-crumbs__sep">
                  /
                </li>
              ) : null}
              {b.current ? (
                <li aria-current="page" title={b.label}>
                  {b.label}
                </li>
              ) : (
                <li>
                  <a href={formatLocation({ route })} title={b.label} onClick={go}>
                    {b.label}
                  </a>
                </li>
              )}
            </Fragment>
          );
        })}
      </ol>
    </nav>
  );
}

/** The route a crumb opens. Folder crumbs may carry a trailing slash (`docs/guides/`); the folder route has none. */
export function crumbRoute(b: BreadcrumbItem): Route {
  if (b.kind === 'folder') return { screen: 'folder', path: b.path.replace(/\/+$/, '') };
  return { screen: 'page', path: b.path };
}
