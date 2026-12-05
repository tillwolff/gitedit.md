import type { ReactNode } from 'react';
import { Breadcrumb as AriaBreadcrumb, Breadcrumbs as AriaBreadcrumbs, Link as AriaLink, Separator } from 'react-aria-components';
import { cx } from './util';

/**
 * Dividers. Vertical ones are decorative (`aria-hidden`): header 1×20 `#E8E8E8`, status bar 1×12 `#DCDCDC` (margin
 * 0 4), toolbar 1×16 (`on-dark`: `#404040`, margin 0 2). Horizontal ones are a `role="separator"`.
 */
export function Divider({
  orientation = 'vertical',
  length,
  tone = 'subtle',
}: {
  readonly orientation?: 'vertical' | 'horizontal';
  /** Height of a vertical divider (20 header, 12 status bar, 16 toolbars). */
  readonly length?: number;
  readonly tone?: 'subtle' | 'statusbar' | 'on-dark';
}) {
  if (orientation === 'horizontal') return <Separator className={`ge-divider ge-divider--horizontal ge-divider--${tone}`} />;
  const h = length ?? (tone === 'statusbar' ? 12 : tone === 'on-dark' ? 16 : 20);
  return <span aria-hidden="true" className={`ge-divider ge-divider--vertical ge-divider--${tone}`} style={{ height: h }} />;
}

export interface BreadcrumbItem {
  readonly id: string;
  readonly label: ReactNode;
  /** Link target; or use `onAction` on {@link Breadcrumbs}. */
  readonly href?: string;
}

/**
 * Page header breadcrumb (Main, Edit, Source, Folder, History): `<nav aria-label="Breadcrumb">`, 13px `#595959`, gap 8,
 * "/" separators `#BDBDBD` (`aria-hidden`), current item `#0A0A0A` 500 with `aria-current="page"` (the last item).
 */
export function Breadcrumbs({
  items,
  onAction,
  label = 'Breadcrumb',
  className,
}: {
  readonly items: readonly BreadcrumbItem[];
  readonly onAction?: (id: string) => void;
  readonly label?: string;
  readonly className?: string;
}) {
  return (
    <nav aria-label={label} className={cx('ge-breadcrumbs', className)}>
      <AriaBreadcrumbs items={items} className="ge-breadcrumbs__list" {...(onAction ? { onAction: (k) => onAction(String(k)) } : {})}>
        {(item) => (
          <AriaBreadcrumb id={item.id} className="ge-breadcrumbs__item">
            {({ isCurrent }) => (
              <>
                <AriaLink className="ge-breadcrumbs__link" {...(item.href && !isCurrent ? { href: item.href } : {})}>
                  {item.label}
                </AriaLink>
                {isCurrent ? null : (
                  <span aria-hidden="true" className="ge-breadcrumbs__sep">
                    /
                  </span>
                )}
              </>
            )}
          </AriaBreadcrumb>
        )}
      </AriaBreadcrumbs>
    </nav>
  );
}
