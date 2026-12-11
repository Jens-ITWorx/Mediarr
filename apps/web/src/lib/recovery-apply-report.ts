import { t } from "../i18n/messages.js";

/**
 * OP116 — the result report after applying a library recovery (Herstellen / herbouwen): what was
 * applied, what was skipped and why, what failed. Built only from what the apply call returned:
 * each apply is one server transaction, so a refused or failed apply changed nothing for any of its
 * items, and "already reconstructed/attached" means the exact reviewed result was already there.
 */
export type RecoveryApplyKind = "bind" | "movie" | "episode" | "pack";
export type RecoveryApplyOutcome =
  | { status: "reconstructed" | "already-reconstructed" | "bound" | "already-bound" }
  | { error: string };

export interface RecoveryApplyInput {
  kind: RecoveryApplyKind;
  /** the title the reviewed preview named */
  title: string;
  /** one label per item in the apply (episodes of a pack, or the single item) */
  items: string[];
  outcome: RecoveryApplyOutcome;
}

export interface RecoveryReportRow {
  label: string;
  result: "applied" | "skipped" | "failed";
  reason: string | null;
}

export interface RecoveryApplyReport {
  title: string;
  applied: number;
  skipped: number;
  failed: number;
  summary: string;
  rows: RecoveryReportRow[];
  /** true when nothing changed (all skipped or failed) */
  nothingChanged: boolean;
}

export function recoveryApplyReport(input: RecoveryApplyInput): RecoveryApplyReport {
  const labels = input.items.length > 0 ? input.items : [input.title];
  let rows: RecoveryReportRow[];
  if ("error" in input.outcome) {
    const reason = input.outcome.error.trim() || t("recoveryReport.failedUnknown");
    rows = labels.map((label) => ({ label, result: "failed", reason }));
  } else if (input.outcome.status === "already-reconstructed" || input.outcome.status === "already-bound") {
    const reason = t(input.outcome.status === "already-bound" ? "recoveryReport.alreadyBound" : "recoveryReport.alreadyReconstructed");
    rows = labels.map((label) => ({ label, result: "skipped", reason }));
  } else {
    rows = labels.map((label) => ({ label, result: "applied", reason: null }));
  }
  const count = (result: RecoveryReportRow["result"]) => rows.filter((row) => row.result === result).length;
  const applied = count("applied");
  const skipped = count("skipped");
  const failed = count("failed");
  const parts = [
    t("recoveryReport.applied", { count: applied }),
    t("recoveryReport.skipped", { count: skipped }),
    ...(failed > 0 ? [t("recoveryReport.failed", { count: failed })] : []),
  ];
  return { title: input.title, applied, skipped, failed, summary: parts.join(" · "), rows, nothingChanged: applied === 0 };
}

/** "S01E02 · Pilot" for an episode item of a reconstruction preview. */
export function episodeLabel(episode: { seasonNumber: number; episodeNumber: number; title: string }): string {
  const code = `S${String(episode.seasonNumber).padStart(2, "0")}E${String(episode.episodeNumber).padStart(2, "0")}`;
  return episode.title ? `${code} · ${episode.title}` : code;
}
