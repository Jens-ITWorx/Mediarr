/** ST092: one stored secret's age as the server reports it (never the value). */
export interface SecretAge {
  kind: "indexer" | "download-client" | "integration";
  id: string;
  name: string;
  precision: "exact" | "range";
  setAt: string | null;
  earliest: string;
  latest: string;
  ageDays: number;
}

/** Secrets older than this are flagged for rotation. */
export const OLD_SECRET_DAYS = 365;

/** Pure: where the operator replaces a secret of this kind. */
export function replaceTarget(kind: SecretAge["kind"]): { to: "/indexers" | "/settings" | "/integrations"; hash?: string } {
  if (kind === "indexer") return { to: "/indexers" };
  if (kind === "download-client") return { to: "/settings", hash: "download-clients" };
  return { to: "/integrations" };
}

/** Pure: flag secrets that are (at least) a year old. */
export function isOldSecret(secret: Pick<SecretAge, "ageDays">): boolean {
  return secret.ageDays >= OLD_SECRET_DAYS;
}
