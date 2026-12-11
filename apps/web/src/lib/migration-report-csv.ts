import { t } from "../i18n/messages.js";
import { csvLines } from "./csv.js";

/**
 * ST121: a saved file-reconciliation report as CSV — one line per finding with its kind, the item,
 * where it was on the donor side and in Mediarr, and the reason. Every finding is included, not
 * only the first fifty the page shows.
 */
interface Finding {
  title: string;
  externalId: string;
  season?: number;
  episodes?: number[];
  donorPath: string;
  mediarrPath?: string;
  reason: string;
}

export type SonarrHold = Pick<Finding, "donorPath" | "reason"> & Partial<Finding>;

interface HoldPage {
  findings: SonarrHold[];
  nextAfter: number | null;
}

export async function allSonarrHolds(expected: number, read: (after: number) => Promise<HoldPage>) {
  const holds: SonarrHold[] = [];
  let after = 0;
  for (;;) {
    const page = await read(after);
    holds.push(...page.findings);
    if (page.nextAfter === null && holds.length === expected) return holds;
    if (!Number.isSafeInteger(page.nextAfter) || page.nextAfter === null ||
        page.nextAfter <= after || !page.findings.length || holds.length >= expected)
      throw new Error(t("migration.files.exportError"));
    after = page.nextAfter;
  }
}

export const MIGRATION_FINDING_KINDS = ["unmatched", "missingOnDisk", "unverifiable", "sizeMismatch"] as const;

export function migrationReportCsv(report: {
  mode: string;
  domain: string;
  findings: Record<(typeof MIGRATION_FINDING_KINDS)[number], readonly Finding[]> & { sonarrHeld?: readonly SonarrHold[] };
}): string {
  const header = [
    t("migrationCsv.col.kind"),
    t("migrationCsv.col.title"),
    t("migrationCsv.col.externalId"),
    t("migrationCsv.col.season"),
    t("migrationCsv.col.episodes"),
    t("migrationCsv.col.donorPath"),
    t("migrationCsv.col.mediarrPath"),
    t("migrationCsv.col.reason"),
    t("migrationCsv.col.mode"),
  ];
  const rows = ([...MIGRATION_FINDING_KINDS, "sonarrHeld"] as const).flatMap((kind) =>
    (report.findings[kind] ?? []).map((finding) => [
      kind,
      finding.title,
      finding.externalId,
      finding.season ?? null,
      finding.episodes?.join(" ") ?? null,
      finding.donorPath,
      finding.mediarrPath ?? null,
      finding.reason,
      `${report.domain} ${report.mode}`,
    ])
  );
  return csvLines([header, ...rows]);
}
