import { t } from "../i18n/messages.js";

/**
 * Display copy for server diagnostics that stay English on the wire. Compatibility clients, the
 * assistant and audit records keep the original text; only what a person reads here is translated.
 * Anything unrecognised is shown verbatim, because hiding a diagnostic is worse than not translating.
 */

/** "default: no present file" names a slot only when there is more than the default one. */
export function wantedReasonLabel(reason: string): string {
  const missing = /^(.+): no present file$/.exec(reason);
  if (missing) {
    const slot = missing[1]!;
    return slot === "default"
      ? t("ux.wanted.missing")
      : t("ux.wanted.missingSlot", { slot });
  }
  const below = /^(.+): below (.+)$/.exec(reason);
  if (below) {
    const slot = below[1]!;
    const cutoff = below[2]!;
    return slot === "default"
      ? t("ux.wanted.belowCutoff", { cutoff })
      : t("ux.wanted.belowCutoffSlot", { slot, cutoff });
  }
  return reason;
}

/** What a failed download-client check means, in words that point at the fix. */
export function clientErrorLabel(raw: string): string {
  const blocked = /^Outbound request to "?([^"]+?)"? blocked: resolves only to private addresses/.exec(raw);
  if (blocked) return t("ux.client.privateAddress", { host: blocked[1]! });
  if (/authentication failed/i.test(raw)) return t("ux.client.authFailed");
  if (/ECONNREFUSED|connection refused/i.test(raw)) return t("ux.client.refused");
  if (/ETIMEDOUT|timed? ?out/i.test(raw)) return t("ux.client.timeout");
  if (/ENOTFOUND|EAI_AGAIN/i.test(raw)) return t("ux.client.notFound");
  return raw;
}

/** A stored job diagnostic needs an honest fallback; its exact text belongs in technical details. */
export function backgroundFailureText(raw: string): string {
  const known = clientErrorLabel(raw);
  return known === raw ? t("mav.failure.operation") : known;
}

export interface DiagnosisText {
  id: string;
  problem: string;
  likelyCause: string;
  impact: string;
  dataSafety: string;
  recommended: string;
}

/** Health Coach diagnoses are keyed by id prefix; the name inside the problem text is user data. */
export function diagnosisCopy<T extends DiagnosisText>(diagnosis: T): T {
  const safety = t("ux.coach.dataSafety");
  if (diagnosis.id.startsWith("path-mapping:")) {
    const name = /^(.+) download path may be unreachable$/.exec(diagnosis.problem)?.[1];
    if (name === undefined) return diagnosis;
    return {
      ...diagnosis,
      problem: t("ux.coach.pathMapping.problem", { name }),
      likelyCause: t("ux.coach.pathMapping.cause"),
      impact: t("ux.coach.pathMapping.impact"),
      dataSafety: safety,
      recommended: t("ux.coach.pathMapping.recommended"),
    };
  }
  if (diagnosis.id.startsWith("integration:")) {
    const match = /^(.+) \((.+)\) is unreachable or rejecting requests$/.exec(diagnosis.problem);
    if (!match) return diagnosis;
    return {
      ...diagnosis,
      problem: t("ux.coach.integration.problem", { name: match[1]!, kind: match[2]! }),
      likelyCause: diagnosis.likelyCause.startsWith("credential rejected")
        ? t("ux.coach.integration.causeCredential")
        : t("ux.coach.integration.causeDown"),
      impact: t("ux.coach.integration.impact"),
      dataSafety: safety,
      recommended: t("ux.coach.integration.recommended"),
    };
  }
  return diagnosis;
}

/** The protocol token in a server-side disabled reason is never display text. */
export function disabledReasonLabel(reason: string | null | undefined): string | undefined {
  if (!reason) return undefined;
  return reason.includes("SHADOW_OBSERVE") ? t("ux.observe.mutationsDenied") : reason;
}

export type WantedReasonPart =
  | { kind: "text"; text: string }
  | { kind: "upgrade"; slot: string; current: string; target: string; score: string | null };

type WantedUpgrade = { slot: string; current: string; target: string; currentScore?: number | undefined; targetScore?: number | null | undefined };

/**
 * FS122: the custom-format score beside a below-cutoff upgrade: "CF 20 → 100" when the profile has
 * a score cutoff, "CF 20" when it has none; null for an older server that did not send the score.
 */
export function wantedUpgradeScore(upgrade: WantedUpgrade): string | null {
  if (typeof upgrade.currentScore !== "number" || !Number.isFinite(upgrade.currentScore)) return null;
  return typeof upgrade.targetScore === "number" && Number.isFinite(upgrade.targetScore)
    ? t("wanted.upgradeScore", { current: upgrade.currentScore, target: upgrade.targetScore })
    : t("wanted.upgradeScoreOnly", { current: upgrade.currentScore });
}

/**
 * VI083: a below-cutoff reason becomes "current → target" when the server named both, so the reason
 * for an upgrade reads at a glance; every other reason keeps its sentence.
 */
export function wantedReasonParts(item: { reasons: readonly string[]; upgrades?: readonly WantedUpgrade[] | undefined }): WantedReasonPart[] {
  const upgrades = new Map((item.upgrades ?? []).map((upgrade) => [upgrade.slot, upgrade]));
  return item.reasons.map((reason): WantedReasonPart => {
    const below = /^(.+): below (.+)$/.exec(reason);
    const upgrade = below ? upgrades.get(below[1]!) : undefined;
    return upgrade && upgrade.target === below![2]
      ? { kind: "upgrade", slot: upgrade.slot, current: upgrade.current, target: upgrade.target, score: wantedUpgradeScore(upgrade) }
      : { kind: "text", text: wantedReasonLabel(reason) };
  });
}
