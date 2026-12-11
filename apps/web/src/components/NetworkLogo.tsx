import { useState } from "react";
import { seriesNetworkLogoUrl } from "../lib/network-logo.js";

/** Decorative companion to the existing readable network text; a failed image leaves that text intact. */
export function NetworkLogo({ url }: { url: unknown }) {
  const source = seriesNetworkLogoUrl(url);
  return source ? <CurrentNetworkLogo key={source} source={source} /> : null;
}
function CurrentNetworkLogo({ source }: { source: string }) {
  const [failed, setFailed] = useState(false);
  return failed ? null : (
    <img
      src={source}
      alt=""
      aria-hidden="true"
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className="series-network-logo ml-2 inline-block h-5 max-w-24 align-middle object-contain"
    />
  );
}
