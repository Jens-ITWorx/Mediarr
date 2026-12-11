import type { SafeHttpClient } from "@mediarr/networking";

/**
 * ST080 (owner decision 2026-11-11): link Plex with a short code instead of pasting a token.
 * Mediarr asks plex.tv for a PIN, the operator enters its code at https://plex.tv/link, and the
 * check returns the account token once linked. plex.tv is contacted only during linking.
 */
export const PLEX_TV = "https://plex.tv";
export const PLEX_LINK_PAGE = "https://plex.tv/link";

export interface PlexPin {
  id: number;
  code: string;
  expiresAt: string | null;
}

function plexHeaders(clientIdentifier: string): Record<string, string> {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(clientIdentifier)) throw new Error("invalid Plex client identifier");
  return {
    accept: "application/json",
    "X-Plex-Product": "Mediarr",
    "X-Plex-Client-Identifier": clientIdentifier,
  };
}

/** A 4-character PIN for plex.tv/link (strong=false is what the link page accepts). */
export async function createPlexPin(http: SafeHttpClient, clientIdentifier: string): Promise<PlexPin> {
  const res = await http.request(`${PLEX_TV}/api/v2/pins?strong=false`, {
    method: "POST",
    headers: plexHeaders(clientIdentifier),
    timeoutMs: 10_000,
    maxResponseBytes: 64 * 1024,
  });
  const body = res.json() as { id?: unknown; code?: unknown; expiresAt?: unknown };
  if (typeof body.id !== "number" || typeof body.code !== "string" || !/^[A-Za-z0-9]{4,32}$/.test(body.code))
    throw new Error("plex.tv returned an unexpected PIN");
  return { id: body.id, code: body.code, expiresAt: typeof body.expiresAt === "string" ? body.expiresAt : null };
}

/** The account token once the code was entered; null while it is still pending. */
export async function checkPlexPin(http: SafeHttpClient, clientIdentifier: string, pinId: number): Promise<string | null> {
  if (!Number.isSafeInteger(pinId) || pinId <= 0) throw new Error("invalid Plex PIN id");
  const res = await http.request(`${PLEX_TV}/api/v2/pins/${pinId}`, {
    headers: plexHeaders(clientIdentifier),
    timeoutMs: 10_000,
    maxResponseBytes: 64 * 1024,
  });
  const body = res.json() as { authToken?: unknown };
  return typeof body.authToken === "string" && /^[A-Za-z0-9_-]{8,256}$/.test(body.authToken) ? body.authToken : null;
}
