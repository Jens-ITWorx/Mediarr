/**
 * ST058: after a connection test, say whether the reported client version is one Mediarr's
 * adapter speaks. Fail closed: an unknown kind or an unparseable version is "unknown", never
 * "supported".
 */
export type ClientCompatibility =
  | { state: "supported"; minimum: string }
  | { state: "unsupported"; minimum: string }
  | { state: "unknown" };

/** Lowest version whose API the adapter uses (qBittorrent WebAPI v2 arrived in 4.1). */
export const CLIENT_MINIMUM_VERSIONS: Readonly<Record<string, string>> = {
  qbittorrent: "4.1.0",
  transmission: "2.80",
  deluge: "2.0.0",
  sabnzbd: "3.0.0",
  nzbget: "16.0",
};

function parts(version: string): number[] | null {
  const match = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(version.trim());
  if (!match) return null;
  return [match[1], match[2], match[3]].map((part) => (part == null ? 0 : Number(part)));
}

export function clientVersionCompatibility(
  kind: string,
  version: string | null | undefined,
): ClientCompatibility {
  const minimum = CLIENT_MINIMUM_VERSIONS[kind];
  if (!minimum || !version) return { state: "unknown" };
  const have = parts(version);
  const need = parts(minimum);
  if (!have || !need) return { state: "unknown" };
  for (let i = 0; i < 3; i += 1) {
    if (have[i]! > need[i]!) return { state: "supported", minimum };
    if (have[i]! < need[i]!) return { state: "unsupported", minimum };
  }
  return { state: "supported", minimum };
}
