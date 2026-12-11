import { t, type MessageKey } from "../i18n/messages.js";

/**
 * OP082 — one search with a temporarily lower quality. Pure reading/decision helpers for the
 * Download problems page; the server owns every rule (which qualities, expiry, one search only).
 */

export const RELAXATION_HOURS = [4, 24, 72] as const;
export const DEFAULT_RELAXATION_HOURS = 24;

export type RelaxationStatus = "pending" | "grabbed" | "no_result" | "expired" | "refused";
export type RelaxationReason = "unsupported_domain" | "select_representation" | "no_lower_quality" | "pending";

export interface RelaxationHistoryItem {
  id: string;
  extraQuality: string;
  representation: string | null;
  status: RelaxationStatus;
  outcome: string | null;
  createdAt: string;
  expiresAt: string;
  finishedAt: string | null;
}

export interface RelaxationOptions {
  eligible: boolean;
  reason: RelaxationReason | null;
  profile: { name: string | null; allowed: string[]; cutoff: string; upgradesAllowed: boolean } | null;
  choices: string[];
  history: RelaxationHistoryItem[];
}

/** Only movies and episodes use the video quality ladder this exception widens. */
export function relaxationSupported(resourceRef: string | null | undefined): boolean {
  return typeof resourceRef === "string" && /^(movie|episode):[^:]+$/.test(resourceRef);
}

const STATUSES: readonly RelaxationStatus[] = ["pending", "grabbed", "no_result", "expired", "refused"];
const REASONS: readonly RelaxationReason[] = ["unsupported_domain", "select_representation", "no_lower_quality", "pending"];
const isString = (value: unknown): value is string => typeof value === "string";
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);

/** Strict reader: anything unexpected is an error, never a guessed option. */
export function readRelaxationOptions(raw: unknown): RelaxationOptions {
  const fail = (): never => {
    throw new Error(t("qualityRelax.invalidAnswer"));
  };
  if (!raw || typeof raw !== "object") return fail();
  const value = raw as Record<string, unknown>;
  if (typeof value.eligible !== "boolean" || !isStringArray(value.choices) || !Array.isArray(value.history)) return fail();
  const reason = value.reason === null ? null : REASONS.find((entry) => entry === value.reason) ?? fail();
  let profile: RelaxationOptions["profile"] = null;
  if (value.profile !== null) {
    const p = value.profile as Record<string, unknown> | undefined;
    if (!p || !isStringArray(p.allowed) || !isString(p.cutoff) || typeof p.upgradesAllowed !== "boolean" || !(p.name === null || isString(p.name)))
      return fail();
    profile = { name: p.name as string | null, allowed: p.allowed, cutoff: p.cutoff, upgradesAllowed: p.upgradesAllowed };
  }
  const history = value.history.map((entry): RelaxationHistoryItem => {
    const h = entry as Record<string, unknown> | null;
    if (!h || !isString(h.id) || !isString(h.extraQuality) || !isString(h.createdAt) || !isString(h.expiresAt)) return fail();
    const status = STATUSES.find((s) => s === h.status) ?? fail();
    return {
      id: h.id,
      extraQuality: h.extraQuality,
      representation: isString(h.representation) ? h.representation : null,
      status,
      outcome: isString(h.outcome) ? h.outcome : null,
      createdAt: h.createdAt,
      expiresAt: h.expiresAt,
      finishedAt: isString(h.finishedAt) ? h.finishedAt : null,
    };
  });
  // eligibility needs at least one offered quality; a server saying otherwise is not trusted
  return { eligible: value.eligible && value.choices.length > 0, reason, profile, choices: value.choices, history };
}

export function relaxationStatusKey(status: RelaxationStatus): MessageKey {
  return `qualityRelax.status.${status}` as MessageKey;
}

export function relaxationReasonKey(reason: RelaxationReason): MessageKey {
  return `qualityRelax.reason.${reason}` as MessageKey;
}

/** What the operator is told before confirming; it names the quality, the window and the cutoff. */
export function relaxationEffect(options: RelaxationOptions, quality: string, hours: number): string {
  const cutoff = options.profile?.cutoff ?? "—";
  const base = t("qualityRelax.effect", { quality, hours: String(hours), cutoff });
  return options.profile?.upgradesAllowed === false ? `${base} ${t("qualityRelax.effectNoUpgrades")}` : base;
}
