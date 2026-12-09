'use client';

import Script from 'next/script';

/**
 * Google's unified "Google tag" base code, loaded after the page is
 * interactive so it never competes with the checkout for a phone's bandwidth.
 * Only the container tag loads here — the conversion event itself fires from
 * the order confirmation page (see `PurchasePixel` in `pedido/[orderNumber]/live.tsx`),
 * once payment is actually confirmed, never on page view.
 *
 * `tagId` is checked to look like `GTM-XXXXXXX` by the server before it gets
 * here (lib/pixel-ids.ts) — it is interpolated into a script `src`, and a
 * configuration value must never be able to become an arbitrary URL.
 */
export function GoogleAdsTag({ tagId }: { tagId: string }) {
  return (
    <Script id="google-ads-tag" strategy="afterInteractive">
      {`window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('js',new Date());
(function(d,s,id){var e=d.createElement(s);e.async=!0;e.src='https://www.googletagmanager.com/gtm.js?id='+id;
var f=d.getElementsByTagName(s)[0];f.parentNode.insertBefore(e,f);})(document,'script','${tagId}');`}
    </Script>
  );
}
