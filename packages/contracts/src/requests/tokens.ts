/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const postTokensByIdRevokeParamsSchema = z.object({ id: z.string() });

export const postTokensBodySchema_cc27 = z.number().int().min(1).max(365).default(90);

export const postTokensBodySchema = z.string().min(1).max(80);

export function isSeerrLibraryToken(scopes: readonly string[]): boolean {
  return scopes.length === 1 &&
    (scopes[0] === "compat:radarr-library" || scopes[0] === "compat:sonarr-library");
}
