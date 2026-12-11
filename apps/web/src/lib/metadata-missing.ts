import { t, type MessageKey } from "../i18n/messages.js";

/** ST068: what concretely stops working while a provider has no credential. */
const MISSING: Record<string, MessageKey> = {
  tmdb: "metadataMissing.tmdb",
  tvdb: "metadataMissing.tvdb",
  comicvine: "metadataMissing.comicvine",
  metron: "metadataMissing.metron",
  trakt: "metadataMissing.trakt",
  acoustid: "metadataMissing.acoustid",
  googlebooks: "metadataMissing.googlebooks",
  igdb: "metadataMissing.igdb",
};

export interface CredentialState {
  key: string;
  configured: boolean;
}

/**
 * The line to show under a provider without a usable credential, or null when it has one, needs
 * none, or only optional keys are missing.
 */
export function missingWithoutCredential(
  providerKey: string,
  credentials: readonly CredentialState[],
  optionalKeys: readonly string[] = []
): string | null {
  const required = credentials.filter((credential) => !optionalKeys.includes(credential.key));
  if (required.length === 0 || required.every((credential) => credential.configured)) return null;
  const key = MISSING[providerKey];
  return key ? t(key) : null;
}
