import { Secret } from "@mediarr/config";
import type { ExtractorAuth } from "./extractor.js";

/**
 * YouTube / creator auth-profile model. Extraction runs ANONYMOUS by default. Two escalations
 * exist, each modelled explicitly and conservatively:
 *
 *  - cookies: only for genuinely gated content (private / age-restricted / members-only). Cookies
 *    carry a real account-restriction risk, so a cookies profile MUST carry an acknowledged warning
 *    and is only ever applied when discovery/failure classification says auth is actually required.
 *  - po-token: a Proof-of-Origin token supplied at RUNTIME by an EXTERNAL provider plugin (e.g. an
 *    mweb PO-token provider). Mediarr never stores a static PO token — it references the provider
 *    and fetches per request; provider health is tracked SEPARATELY from cookie validity.
 *
 * Every secret (cookie material) is a {@link Secret}: it only leaves through `.reveal()`, and every
 * serialization path (status, snapshot, logs, API read-back) yields "[REDACTED]". The cookies file
 * itself lives on disk with restricted permissions; only its PATH is referenced here.
 */

export type AuthMode = "anonymous" | "cookies" | "po-token";

export interface AuthProfile {
  id: string;
  name: string;
  mode: AuthMode;
  /** filesystem path to a Netscape cookies.txt (content stays on disk; never serialized) */
  cookiesFile?: string;
  /** base URL / reference of an external PO-token provider plugin (mweb). NOT a token value. */
  poTokenProviderUrl?: string;
  /** the owner explicitly acknowledged the account-restriction risk of using cookies */
  cookieRiskAcknowledged?: boolean;
}

/** PO-token provider health is tracked independently of whether cookies are valid. */
export interface AuthProfileHealth {
  profileId: string;
  lastCheckedAt: string | null;
  reachable: boolean;
  poTokenProviderHealthy: boolean | null; // null when the profile does not use a PO-token provider
  lastError: string | null;
}

/** A profile view SAFE to return from an API / embed in a snapshot — no secret material at all. */
export interface PublicAuthProfile {
  id: string;
  name: string;
  mode: AuthMode;
  cookiesConfigured: boolean;
  poTokenProviderConfigured: boolean;
  cookieRiskAcknowledged: boolean;
  warnings: string[];
}

/** The conservative, explicit warning attached to any cookies-based profile. */
export function cookieRiskWarning(profile: AuthProfile): string | null {
  if (profile.mode !== "cookies") return null;
  return "Using account cookies can associate downloads with your account and risks rate-limiting, temporary blocks, or account restrictions. Apply cookies only to private/age-restricted/members content.";
}

/** Reduces a profile to a leak-proof public view. Used by APIs, the Decision/Snapshot inspector, logs. */
export function redactAuthProfile(profile: AuthProfile): PublicAuthProfile {
  const warnings: string[] = [];
  const w = cookieRiskWarning(profile);
  if (w) warnings.push(w);
  if (profile.mode === "cookies" && !profile.cookieRiskAcknowledged) {
    warnings.push("Cookie account-restriction risk not acknowledged; profile will not be applied.");
  }
  if (profile.mode === "cookies" && !profile.cookiesFile) warnings.push("Cookies mode selected but no cookies file configured.");
  if (profile.mode === "po-token" && !profile.poTokenProviderUrl) warnings.push("PO-token mode selected but no provider configured.");
  return {
    id: profile.id,
    name: profile.name,
    mode: profile.mode,
    cookiesConfigured: Boolean(profile.cookiesFile),
    poTokenProviderConfigured: Boolean(profile.poTokenProviderUrl),
    cookieRiskAcknowledged: Boolean(profile.cookieRiskAcknowledged),
    warnings,
  };
}

/**
 * Resolves the {@link ExtractorAuth} an extraction should actually use. Fails CLOSED for cookies:
 * a cookies profile whose risk was not acknowledged, or that has no file, resolves to anonymous.
 * Returns `{ auth, applied, reason }` so the caller can record WHY (into the immutable snapshot)
 * without ever exposing the cookie material.
 */
export function resolveExtractorAuth(profile: AuthProfile | null | undefined): {
  auth: ExtractorAuth | undefined;
  applied: AuthMode;
  reason: string;
} {
  if (!profile || profile.mode === "anonymous") return { auth: undefined, applied: "anonymous", reason: "anonymous extraction" };
  if (profile.mode === "cookies") {
    if (!profile.cookieRiskAcknowledged) return { auth: undefined, applied: "anonymous", reason: "cookie risk not acknowledged — falling back to anonymous" };
    if (!profile.cookiesFile) return { auth: undefined, applied: "anonymous", reason: "no cookies file — falling back to anonymous" };
    return { auth: { cookiesFile: profile.cookiesFile }, applied: "cookies", reason: "applied account cookies for gated content" };
  }
  // po-token
  if (!profile.poTokenProviderUrl) return { auth: undefined, applied: "anonymous", reason: "no PO-token provider — falling back to anonymous" };
  return { auth: { poTokenProvider: profile.poTokenProviderUrl }, applied: "po-token", reason: "using external PO-token provider" };
}

/**
 * Wraps raw cookie material as a {@link Secret} so it can be held/passed without ever landing in a
 * log, status payload, or snapshot. The value only escapes through `.reveal()` when writing the
 * on-disk cookies file with restricted permissions.
 */
export function wrapCookieMaterial(raw: string): Secret {
  return new Secret(raw);
}
