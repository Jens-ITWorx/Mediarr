/**
 * ST056 (without probing): from what the operator typed — a pasted web address or a port — suggest
 * the client type and fill host, port, HTTPS and URL base. Mediarr never scans ports or contacts
 * the host for this; the suggestion is only a reading of the address, and "Test connection" stays
 * the proof.
 */
export interface ParsedAddress {
  host: string;
  port: number | null;
  useSsl: boolean;
  urlBase: string;
}

const PATH_HINTS: readonly [RegExp, string][] = [
  [/\/transmission(\/|$)/i, "transmission"],
  [/\/sabnzbd(\/|$)/i, "sabnzbd"],
  [/\/nzbget(\/|$)/i, "nzbget"],
  [/\/(rutorrent|rpc2)(\/|$)/i, "rtorrent"],
  [/\/flood(\/|$)/i, "flood"],
];

/** A full address pasted into the host field ("http://nas:9091/transmission/web/"). */
export function parseClientAddress(text: string): ParsedAddress | null {
  const trimmed = text.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (!url.hostname) return null;
  const useSsl = url.protocol === "https:";
  // the web UI lives under the base; Transmission's /transmission/web is served from /transmission
  const path = url.pathname.replace(/\/+$/, "").replace(/\/web$/i, "");
  return {
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port: url.port ? Number(url.port) : null,
    useSsl,
    urlBase: path === "" || path === "/" ? "" : path,
  };
}

export interface ClientSuggestion {
  /** filled-in values when a full address was pasted */
  parsed: ParsedAddress | null;
  /** client types this address most likely belongs to (empty = no idea) */
  kinds: string[];
  /** true when the chosen type is not among them */
  mismatch: boolean;
}

export function suggestClient(
  input: { host: string; port: string; kind: string },
  supported: readonly string[],
  defaultPorts: Readonly<Record<string, number>>
): ClientSuggestion | null {
  const parsed = parseClientAddress(input.host);
  const port = parsed?.port ?? (/^\d{1,5}$/.test(input.port.trim()) ? Number(input.port.trim()) : null);
  const pathKind = parsed ? PATH_HINTS.find(([pattern]) => pattern.test(parsed.urlBase))?.[1] : undefined;
  let kinds: string[] = [];
  if (pathKind && supported.includes(pathKind)) kinds = [pathKind];
  else if (port !== null)
    kinds = supported.filter((kind) => defaultPorts[kind] === port && port !== 80 && port !== 443);
  if (!parsed && kinds.length === 0) return null;
  const mismatch = kinds.length > 0 && !kinds.includes(input.kind);
  // nothing to say when the address is a plain port that already fits the chosen type
  if (!parsed && !mismatch) return null;
  return { parsed, kinds, mismatch };
}
