import { createHash } from "node:crypto";
import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import {
  currentFormatVersion,
  lockCustomFormats,
  normalizeArrCustomFormat,
  normalizeAonarrCustomFormat,
  recordCustomFormatRevision,
} from "@mediarr/release-engine";

export interface FormatRepairRequest {
  formatId: string;
  sourceApp: "radarr" | "sonarr" | "aonarr";
  donorFormat: Record<string, unknown>;
}

export class FormatRepairConflict extends Error {}

function digest(value: unknown): string {
  function canonical(input: unknown): unknown {
    if (Array.isArray(input)) return input.map(canonical);
    if (input && typeof input === "object")
      return Object.fromEntries(
        Object.entries(input)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, item]) => [key, canonical(item)])
      );
    return input;
  }
  return createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex");
}

/** A fresh source definition is mandatory: old migration payloads may already have lost rules. */
export async function previewFormatRepair(db: Db, request: FormatRepairRequest) {
  const version = await currentFormatVersion(db);
  const row = await db
    .selectFrom("custom_formats")
    .selectAll()
    .where("id", "=", request.formatId)
    .executeTakeFirst();
  if (!row) throw new Error("Select an existing custom format to repair");
  if (request.donorFormat.name !== row.name)
    throw new Error(
      "The source format name must exactly match the selected format; repair does not rename identities"
    );
  const mapped =
    request.sourceApp === "aonarr"
      ? normalizeAonarrCustomFormat(request.donorFormat.conditionGroups)
      : normalizeArrCustomFormat({ ...request.donorFormat, sourceApp: request.sourceApp });
  if (!mapped.spec || mapped.unsupported.length)
    throw new Error(
      `Source format cannot be repaired without semantic loss: ${mapped.unsupported.join("; ")}`
    );
  const profiles = await db
    .selectFrom("quality_profiles")
    .select(["id", "name", "format_scores", "updated_at"])
    .orderBy("id")
    .execute();
  const affectedProfiles = profiles.flatMap((profile) => {
    const scores = JSON.parse(profile.format_scores) as Record<string, number>;
    const keys = [row.id, row.name].filter(
      (key, index, all) => all.indexOf(key) === index && Object.hasOwn(scores, key)
    );
    return keys.length
      ? [
          {
            id: profile.id,
            name: profile.name,
            scores: Object.fromEntries(keys.map((key) => [key, scores[key]])),
          },
        ]
      : [];
  });
  // Historical reports contain names and aggregate counts, not immutable target IDs or an
  // original-source snapshot. They are evidence for review, never proof of an untouched import.
  const reports = await db
    .selectFrom("migration_reports")
    .select(["id", "source_app", "mode", "plan", "created_at"])
    .where("mode", "=", "apply")
    .orderBy("created_at", "desc")
    .limit(200)
    .execute();
  const historicalReports = reports.flatMap((report) => {
    try {
      const plan = JSON.parse(report.plan) as { items?: { kind?: string; name?: string }[] };
      return plan.items?.some((item) => item.kind === "custom-format" && item.name === row.name)
        ? [{ id: report.id, sourceApp: report.source_app, createdAt: report.created_at }]
        : [];
    } catch {
      return [];
    }
  });
  if (version !== (await currentFormatVersion(db)))
    throw new FormatRepairConflict("Custom formats changed while preparing repair; preview again");
  return {
    formatId: row.id,
    name: row.name,
    before: JSON.parse(row.spec) as unknown,
    after: mapped.spec,
    affectedProfiles,
    historicalReports,
    requiresReview: true as const,
    reason:
      "Historical reports do not prove that this format is unchanged. Review the complete source definition and score impact before applying.",
    changed: digest(JSON.parse(row.spec)) !== digest(mapped.spec),
    // Include even unreferenced profiles: a concurrent new reference must invalidate the preview.
    previewHash: digest({
      row,
      profiles,
      version,
      sourceApp: request.sourceApp,
      donorFormat: request.donorFormat,
      spec: mapped.spec,
    }),
  };
}

/** Atomic, reviewed repair preserves IDs, scopes, guide IDs, profile scores and old decisions. */
export async function applyFormatRepair(
  db: Db,
  request: FormatRepairRequest,
  expectedHash: string,
  reviewed: boolean
) {
  if (!reviewed)
    throw new Error(
      "Explicit review of the source definition and existing profile scores is required"
    );
  return db.transaction().execute(async (tx) => {
    await lockCustomFormats(tx);
    const preview = await previewFormatRepair(tx, request);
    if (preview.previewHash !== expectedHash)
      throw new FormatRepairConflict(
        "The source, format or profile references changed since preview; preview again"
      );
    if (!preview.changed) return { changed: false, version: await currentFormatVersion(tx) };
    await tx
      .updateTable("custom_formats")
      .set({ spec: JSON.stringify(preview.after), updated_at: nowIso() })
      .where("id", "=", request.formatId)
      .execute();
    const version = await recordCustomFormatRevision(tx, {
      source: "import",
      sourceDetail: `reviewed-repair:${request.sourceApp}:${request.formatId}:${expectedHash}`,
      comment: `Explicitly reviewed repair of ${preview.name}; identity and profile scores preserved`,
    });
    return { changed: true, version };
  });
}
