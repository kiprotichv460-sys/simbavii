'use client';

export function Footer() {
  return (
    <footer className="w-full py-1 text-center" aria-hidden="true" />
  );
}

/**
 * The bottom band the footer lives in on the mobile no-code layout.
 *
 * Both Buy placements end in this one box, so toggling the pin never changes
 * the reserved bottom band. The branded footer content is intentionally hidden.
 *
 * The band keeps a consistent 24px reserved footer region: `py-2` here around
 * the hidden footer's `py-1`. The pinned and unpinned mobile layouts therefore
 * retain the same bottom spacing.
 *
 * `children` is the pinned Buy button, which sits above the footer inside the
 * same band (see PinnedBuyBar). Unpinned there is nothing to place, and the
 * scrolling column ends directly on top of this band.
 */
export function FooterBar({ children }: { children?: React.ReactNode }) {
  return (
    <div className="shrink-0 border-t border-border bg-background">
      {children}
      <div className="py-2 text-center">
        <Footer />
      </div>
    </div>
  );
}
