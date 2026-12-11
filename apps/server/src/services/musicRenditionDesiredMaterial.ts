import { createHash } from "node:crypto";
import { z } from "zod";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import { hasMusicRepresentationWriteAdmission } from "@mediarr/domain";
import { captureMusicRenditionBinding, MusicRenditionBindingError } from "@mediarr/soulseek";
import { assertMusicRenditionDesiredCatalogBounded } from "./musicRenditionDesiredCatalog.js";

export interface MusicRenditionDesiredMaterialTarget {
  albumIdentityId: string;
  editionId: string;
  representationId: string;
}

export interface MusicRenditionDesiredMaterial {
  version: 1;
  target: MusicRenditionDesiredMaterialTarget;
  counts: {
    tracks: number;
    mappings: number;
    unmapped: number;
    registeredMissing: number;
  };
  settled: boolean;
  blockers: string[];
  revision: string;
}

export class MusicRenditionDesiredMaterialError extends Error {
  constructor(
    readonly statusCode: 400 | 404 | 409,
    message: string
  ) {
    super(message);
    this.name = "MusicRenditionDesiredMaterialError";
  }
}

const targetSchema = z
  .object({
    albumIdentityId: z.string().uuid(),
    editionId: z.string().uuid(),
    representationId: z.string().uuid(),
  })
  .strict();
const maxMappings = 10_000;
const maxEvidenceBytes = 1024 * 1024;

const textColumns = [
  ["mapping.representation_id", 36, false, "representationId"],
  ["mapping.edition_id", 36, false, "editionId"],
  ["mapping.track_id", 36, false, "trackId"],
  ["mapping.file_asset_id", 36, false, "fileAssetId"],
  ["asset.id", 36, true, "assetId"],
  ["asset.path", 8192, true, "path"],
  ["asset.mtime", 128, true, "mtime"],
  ["asset.media_info", 262_144, true, "mediaInfo"],
  ["asset.discovered_at", 128, true, "discoveredAt"],
  ["asset.verified_at", 128, true, "verifiedAt"],
  ["asset.missing_since", 128, true, "missingSince"],
  ["asset.device_id", 512, true, "deviceId"],
  ["asset.inode", 512, true, "inode"],
  ["asset.quick_hash", 512, true, "quickHash"],
  ["asset.import_quality", 4096, true, "importQuality"],
  ["asset.import_revision", 512, true, "importRevision"],
  ["asset.post_processing_until", 128, true, "postProcessingUntil"],
  ["asset.created_at", 128, true, "createdAt"],
  ["asset.updated_at", 128, true, "updatedAt"],
] as const;

const byteLength = (db: Db, column: string) =>
  isPostgresDb(db)
    ? sql<number>`octet_length(${sql.ref(column)})`
    : sql<number>`length(cast(${sql.ref(column)} as blob))`;

function safety(db: Db) {
  const tooLong = textColumns.map(
    ([column, max]) =>
      sql<number>`case when ${sql.ref(column)} is not null and ${byteLength(db, column)} > ${max} then 1 else 0 end`
  );
  const wrongType = isPostgresDb(db)
    ? []
    : textColumns.map(
        ([column, , nullable]) =>
          sql<number>`case when ${sql.ref(column)} is not null and typeof(${sql.ref(column)}) <> 'text' then 1 when ${nullable ? sql`0` : sql`${sql.ref(column)} is null`} then 1 else 0 end`
      );
  const totalBytes = textColumns
    .map(([column]) => sql<number>`coalesce(${byteLength(db, column)}, 0)`)
    .reduce((sum, item) => sql<number>`(${sum}) + (${item})`);
  const numeric = [
    ["asset.size_bytes", false, 0],
    ["asset.link_count", true, 1],
  ] as const;
  const invalidNumbers = numeric.map(([column, nullable, minimum]) => {
    const ref = sql.ref(column);
    const storage = isPostgresDb(db) ? sql`true` : sql`typeof(${ref}) = 'integer'`;
    return sql<number>`case when asset.id is null then 0 when ${ref} is null then ${nullable ? 0 : 1} when ${storage} and ${ref} >= ${minimum} and ${ref} <= 9007199254740991 then 0 else 1 end`;
  });
  const violations = [...tooLong, ...wrongType, ...invalidNumbers].reduce(
    (sum, item) => sql<number>`(${sum}) + (${item})`
  );
  return { totalBytes, violations };
}

async function preflight(db: Db, representationId: string) {
  const { totalBytes, violations } = safety(db);
  const row = await db
    .selectFrom("music_representation_files as mapping")
    .leftJoin("file_assets as asset", "asset.id", "mapping.file_asset_id")
    .select([
      sql<number>`count(*)`.as("mappingCount"),
      sql<number>`coalesce(sum(${totalBytes}), 0)`.as("evidenceBytes"),
      sql<number>`coalesce(sum(${violations}), 0)`.as("invalidCells"),
    ])
    .where("mapping.representation_id", "=", representationId)
    .executeTakeFirstOrThrow();
  return {
    mappingCount: Number(row.mappingCount),
    evidenceBytes: Number(row.evidenceBytes),
    invalidCells: Number(row.invalidCells),
  };
}

async function read(db: Db, target: MusicRenditionDesiredMaterialTarget) {
  await assertMusicRenditionDesiredCatalogBounded(db, target);
  const binding = await captureMusicRenditionBinding(db, target);
  const checked = await preflight(db, target.representationId);
  if (
    !Object.values(checked).every((value) => Number.isSafeInteger(value) && value >= 0) ||
    checked.mappingCount > maxMappings ||
    checked.invalidCells > 0 ||
    checked.evidenceBytes > maxEvidenceBytes
  )
    throw new MusicRenditionDesiredMaterialError(
      409,
      "Music rendition material evidence is malformed or exceeds its review bound."
    );

  const { totalBytes, violations } = safety(db);
  // Recheck in the projection too: an admitted RC reader must not hydrate data grown after preflight.
  const bounded = sql<boolean>`${violations} = 0 and count(*) over () <= ${maxMappings} and sum(${totalBytes}) over () <= ${maxEvidenceBytes}`;
  const fact = <T>(column: string) =>
    sql<T | null>`case when ${bounded} then ${sql.ref(column)} else null end`;
  const rows = await db
    .selectFrom("music_representation_files as mapping")
    .leftJoin("file_assets as asset", "asset.id", "mapping.file_asset_id")
    .select(textColumns.map(([column, , , alias]) => fact<string>(column).as(alias)))
    .select([
      fact<number>("asset.size_bytes").as("sizeBytes"),
      fact<number>("asset.link_count").as("linkCount"),
      sql<number>`case when ${bounded} then 1 else 0 end`.as("bounded"),
    ])
    .where("mapping.representation_id", "=", target.representationId)
    .orderBy("mapping.track_id")
    .orderBy("mapping.file_asset_id")
    .limit(maxMappings + 1)
    .execute();
  const tracks = new Set(binding.tracks.map((track) => track.id));
  if (
    rows.length !== checked.mappingCount ||
    rows.length > maxMappings ||
    new Set(rows.map((row) => row.trackId)).size !== rows.length ||
    rows.some(
      (row) =>
        row.bounded !== 1 ||
        row.representationId !== target.representationId ||
        row.editionId !== target.editionId ||
        !row.trackId ||
        !tracks.has(row.trackId) ||
        !z.string().uuid().safeParse(row.fileAssetId).success ||
        (row.assetId !== null &&
          (!z.string().uuid().safeParse(row.assetId).success ||
            !row.path?.trim() ||
            /[\u0000-\u001f\u007f]/.test(row.path)))
    )
  )
    throw new MusicRenditionDesiredMaterialError(
      409,
      "Music rendition material changed during capture."
    );

  const registeredMissing = rows.filter(
    (row) => row.assetId === null || row.missingSince !== null
  ).length;
  const blockers = registeredMissing ? ["registered-missing-material"] : [];
  if (rows.some((row) => row.postProcessingUntil !== null))
    blockers.push("post-processing-material");
  const counts = {
    tracks: tracks.size,
    mappings: rows.length,
    unmapped: tracks.size - rows.length,
    registeredMissing,
  };
  const materialRevision = createHash("sha256")
    .update(
      JSON.stringify({
        version: 1,
        target,
        binding: binding.revision,
        tracks: binding.tracks,
        rows,
        counts,
        blockers,
      })
    )
    .digest("hex");
  return {
    version: 1 as const,
    target,
    counts,
    settled: blockers.length === 0,
    blockers,
    revision: materialRevision,
  } satisfies MusicRenditionDesiredMaterial;
}

/** Read-only registered-material evidence. It makes no physical-presence or effect-authority claim. */
export async function captureMusicRenditionDesiredMaterial(
  db: Db,
  input: MusicRenditionDesiredMaterialTarget
): Promise<MusicRenditionDesiredMaterial> {
  const parsed = targetSchema.safeParse(input);
  if (!parsed.success)
    throw new MusicRenditionDesiredMaterialError(400, "Music rendition target is invalid.");
  const target = parsed.data;
  try {
    const capture = (trx: Db) => read(trx, target);
    if (db.isTransaction) {
      if (
        !hasMusicRepresentationWriteAdmission(db, target.representationId) &&
        !(await hasConsistentReadIsolation(db))
      )
        throw new MusicRenditionDesiredMaterialError(
          409,
          "Borrowed transaction has no consistent Music rendition read admission."
        );
      return await capture(db);
    }
    const transaction = db.transaction();
    return await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(capture);
  } catch (error) {
    if (error instanceof MusicRenditionDesiredMaterialError) throw error;
    if (error instanceof MusicRenditionBindingError)
      throw new MusicRenditionDesiredMaterialError(
        409,
        "Music rendition binding is absent or conflicting."
      );
    throw new MusicRenditionDesiredMaterialError(
      409,
      "Music rendition material could not be captured consistently."
    );
  }
}
