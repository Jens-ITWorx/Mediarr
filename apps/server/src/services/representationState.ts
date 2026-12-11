import type { Db } from "@mediarr/database";

/**
 * Domain-agnostic representation state (M39 closes the M21 movie-scoped residual). Movies and
 * audiobooks both project their realized representations onto this ONE shared contract so the reusable
 * Representation UI renders either without duplicated business logic. Domain-specific extras (audiobook
 * parts/chapters/narrators) ride in `detail`; status + actions are shared.
 */
export type SharedRepresentationStatus =
  | "present"
  | "missing"
  | "incomplete"
  | "searching"
  | "downloading"
  | "imported"
  | "upgradable"
  | "retired"
  | "desired";

export interface SharedRepresentationState {
  key: string;
  label: string;
  domain: "movie" | "audiobook";
  monitored: boolean;
  required: boolean;
  status: SharedRepresentationStatus;
  quality: string | null;
  filePath: string | null;
  sizeBytes: number | null;
  detail?: Record<string, unknown>;
  actions: { search?: boolean; monitorToggle?: boolean; m4b?: boolean; publish?: boolean };
}

/** Project an audiobook edition's representations onto the shared contract. */
export async function audiobookRepresentationStates(
  db: Db,
  editionId: string
): Promise<SharedRepresentationState[]> {
  const monitoring = await db
    .selectFrom("audiobook_editions as edition")
    .innerJoin("works as work", "work.identity_id", "edition.work_identity_id")
    .innerJoin("authors as author", "author.identity_id", "work.author_identity_id")
    .select([
      "edition.monitored as edition",
      "work.monitored as work",
      "author.monitored as author",
    ])
    .where("edition.identity_id", "=", editionId)
    .executeTakeFirst();
  const monitored = monitoring?.edition === 1 && monitoring.work === 1 && monitoring.author === 1;
  const reps = await db
    .selectFrom("audiobook_representations")
    .selectAll()
    .where("edition_identity_id", "=", editionId)
    .orderBy("created_at")
    .execute();
  const out: SharedRepresentationState[] = [];
  for (const rep of reps) {
    const parts = await db
      .selectFrom("audiobook_parts as part")
      .leftJoin("file_assets as asset", "asset.id", "part.file_asset_id")
      .selectAll("part")
      .select([
        "asset.id as assetId",
        "asset.path as assetPath",
        "asset.size_bytes as assetSize",
        "asset.missing_since as missingSince",
      ])
      .where("part.representation_id", "=", rep.id)
      .orderBy("part.disc_number")
      .orderBy("part.part_number")
      .orderBy("part.id")
      .execute();
    const linkedFiles = parts.filter((p) => p.assetId !== null && p.missingSince === null);
    const present = linkedFiles.filter((p) => p.status === "present");
    const presentIds = new Set(present.map((p) => p.id));
    const missing = parts.filter((p) => !presentIds.has(p.id));
    const filePath = present[0]?.assetPath ?? null;
    let sizeBytes: number | null = 0;
    const counted = new Set<string>();
    // File bytes remain on disk even when the part's semantic state needs review.
    // Count each catalogued non-missing FileAsset once, not allocated disk blocks.
    for (const part of linkedFiles) {
      if (counted.has(part.assetId!)) continue;
      counted.add(part.assetId!);
      const size = Number(part.assetSize);
      if (
        part.assetSize === null ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        !Number.isSafeInteger(sizeBytes + size)
      ) {
        sizeBytes = null;
        break;
      }
      sizeBytes += size;
    }
    const complete =
      Number.isSafeInteger(rep.part_count) &&
      rep.part_count > 0 &&
      parts.length === rep.part_count &&
      present.length === parts.length;
    const status: SharedRepresentationStatus =
      rep.status === "filled"
        ? complete
          ? "present"
          : present.length > 0
            ? "incomplete"
            : "missing"
        : rep.status === "incomplete"
          ? "incomplete"
          : rep.status === "validating"
            ? "searching"
            : rep.status === "retired"
              ? "retired"
              : "missing";
    const containerLabel = rep.container ? ` · ${rep.container}` : "";
    const label = `${rep.kind === "single-file" ? "Single file" : "Multi-file"}${containerLabel}${rep.source === "generated" ? " (generated)" : ""}`;
    out.push({
      key: rep.id,
      label,
      domain: "audiobook",
      monitored,
      required: rep.is_default === 1,
      status,
      quality: rep.quality,
      filePath,
      sizeBytes,
      detail: {
        kind: rep.kind,
        container: rep.container,
        source: rep.source,
        partCount: rep.part_count,
        presentParts: present.length,
        missingParts: missing.map((m) => ({ disc: m.disc_number, part: m.part_number })),
        totalDurationSeconds: rep.total_duration_seconds,
        generated: rep.source === "generated",
      },
      actions: {
        m4b: rep.kind === "multi-file" && status === "present",
        publish: status === "present",
      },
    });
  }
  return out;
}
