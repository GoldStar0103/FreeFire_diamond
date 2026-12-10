'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

/**
 * Mounted once, app-wide.
 *
 * Jose (2026-12-10): re-uploaded a promotional flyer, and one screen showed
 * it immediately while another — reached by navigating back into it rather
 * than loading it fresh — still showed the old one. The server already
 * answers every storefront page with `Cache-Control: no-store`, but that
 * only governs the network request; the browser's back/forward cache (and
 * Next's own client Router Cache for a page visited earlier in the same
 * session) can restore an already-rendered page with no network request at
 * all, so a header on a request that never happens changes nothing.
 * WhatsApp's in-app browser, where most of this traffic lands, keeps that
 * snapshot particularly readily.
 *
 * `pageshow`'s `persisted` flag is the one reliable signal for "this page
 * just came from that snapshot" — forcing a refresh only then means normal
 * forward navigation is untouched and nobody sees an unnecessary reload.
 */
export function BfcacheRefresh() {
  const router = useRouter();

  useEffect(() => {
    const handler = (event: PageTransitionEvent) => {
      if (event.persisted) router.refresh();
    };
    window.addEventListener('pageshow', handler);
    return () => window.removeEventListener('pageshow', handler);
  }, [router]);

  return null;
}
