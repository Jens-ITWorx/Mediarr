/**
 * ST101: a ready-to-run curl line for a freshly issued token, with the header and path its scope
 * expects. Only scopes with one obvious read-only check get an example; the rest show none rather
 * than a guess.
 */
const COMPAT_STATUS: Record<string, string> = {
  "compat:radarr": "/compat/radarr/api/v3/system/status",
  "compat:radarr-4k": "/compat/radarr-4k/api/v3/system/status",
  "compat:radarr-library": "/compat/radarr-library/api/v3/system/status",
  "compat:sonarr": "/compat/sonarr/api/v3/system/status",
  "compat:sonarr-4k": "/compat/sonarr-4k/api/v3/system/status",
  "compat:sonarr-library": "/compat/sonarr-library/api/v3/system/status",
  "compat:lidarr": "/compat/lidarr/api/v1/system/status",
};

/** Single quotes keep the shell from expanding anything inside the token or URL. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function tokenCurlExample(scopes: readonly string[], origin: string, token: string): string | null {
  const base = origin.replace(/\/+$/, "");
  if (scopes.includes("metrics"))
    return `curl -H ${shellQuote(`Authorization: Bearer ${token}`)} ${shellQuote(`${base}/metrics`)}`;
  const compat = scopes.find((scope) => scope in COMPAT_STATUS);
  if (compat) return `curl -H ${shellQuote(`X-Api-Key: ${token}`)} ${shellQuote(`${base}${COMPAT_STATUS[compat]}`)}`;
  return null;
}
