import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { z } from "zod";
import { AppError, ErrorCode, audioCodecQualityTier } from "@mediarr/contracts";
import { nowIso, sql, type Db } from "@mediarr/database";
import {
  containPath,
  isWithin,
  realPathAllowingMissing,
  type RegisteredRoot,
} from "@mediarr/storage";
import { ADULT_ROOT_ID } from "./adultScope.js";

const POLICY_KEY = "audiobooks.lowBitrateWarning";
const policySchema = z
  .object({ version: z.literal(1), minimumBitrateKbps: z.number().int().min(0).max(1024) })
  .strict();
const revision = (raw: string | null) =>
  createHash("sha256")
    .update(raw ?? "audiobooks.warning.default.v1")
    .digest("hex");
export async function readAudiobookAudioWarningPolicy(db: Db) {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", POLICY_KEY)
    .executeTakeFirst();
  let minimumBitrateKbps = 64;
  if (row) {
    if (row.value.length > 256)
      throw new AppError(
        ErrorCode.CONFLICT,
        "The audio warning setting is invalid; review its saved configuration.",
        409
      );
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.value);
    } catch {
      throw new AppError(
        ErrorCode.CONFLICT,
        "The audio warning setting is invalid; review its saved configuration.",
        409
      );
    }
    const value = policySchema.safeParse(parsed);
    if (!value.success)
      throw new AppError(
        ErrorCode.CONFLICT,
        "The audio warning setting is invalid; review its saved configuration.",
        409
      );
    minimumBitrateKbps = value.data.minimumBitrateKbps;
  }
  return { minimumBitrateKbps, revision: revision(row?.value ?? null) };
}
export async function saveAudiobookAudioWarningPolicy(
  db: Db,
  input: { minimumBitrateKbps: number; expectedRevision: string },
  authorize: (db: Db) => Promise<void>
) {
  const value = policySchema.parse({ version: 1, minimumBitrateKbps: input.minimumBitrateKbps });
  return db.transaction().execute(async (trx) => {
    await authorize(trx);
    const existing = await trx
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", POLICY_KEY)
      .executeTakeFirst();
    if (revision(existing?.value ?? null) !== input.expectedRevision)
      throw new AppError(
        ErrorCode.CONFLICT,
        "The audio warning setting changed. Reload before saving.",
        409
      );
    const raw = JSON.stringify(value);
    const saved = existing
      ? await trx
          .updateTable("app_settings")
          .set({ value: raw, updated_at: nowIso() })
          .where("key", "=", POLICY_KEY)
          .where("value", "=", existing.value)
          .returning("key")
          .executeTakeFirst()
      : await trx
          .insertInto("app_settings")
          .values({ key: POLICY_KEY, value: raw, updated_at: nowIso() })
          .onConflict((oc) => oc.column("key").doNothing())
          .returning("key")
          .executeTakeFirst();
    if (!saved)
      throw new AppError(
        ErrorCode.CONFLICT,
        "The audio warning setting changed. Reload before saving.",
        409
      );
    await authorize(trx);
    return { minimumBitrateKbps: value.minimumBitrateKbps, revision: revision(raw) };
  });
}
export interface AudiobookAudioFacts {
  status: "complete" | "partial" | "unknown";
  codecs: string[];
  channels: number[];
  bitrateKbps: { min: number; max: number } | null;
  measuredParts: number;
  totalParts: number;
  belowFloorParts: number;
  warning: "below_configured_floor" | null;
  minimumBitrateKbps: number;
}
const sourceSchema = z.object({
  deviceId: z.string(),
  inode: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  mtime: z.string().datetime(),
  mtimeNs: z.string(),
  ctimeNs: z.string(),
});
const streamSchema = z.object({
  codec: z.string().regex(/^[a-z0-9_]{1,64}$/),
  channels: z.number().int().min(1).max(256).nullable(),
  bitrate: z.number().int().positive().max(10_000_000_000).optional(),
});
const analysisSchema = z.object({
  sourceIdentity: sourceSchema,
  audio: z.array(streamSchema).min(1).max(32),
});
type Stream = z.infer<typeof streamSchema>;
async function parts(db: Db, editionId: string) {
  return db
    .selectFrom("audiobook_parts as part")
    .innerJoin("audiobook_representations as rep", "rep.id", "part.representation_id")
    .leftJoin("file_assets as asset", "asset.id", "part.file_asset_id")
    .select([
      "part.id",
      "part.representation_id",
      "part.status",
      "rep.part_count as declaredPartCount",
      "rep.status as representationStatus",
      "asset.id as assetId",
      "asset.path",
      "asset.device_id",
      "asset.inode",
      "asset.size_bytes",
      "asset.mtime",
      "asset.missing_since",
      "asset.post_processing_until",
    ])
    .select(
      sql<
        string | null
      >`case when length(asset.media_info) <= 65536 then asset.media_info else null end`.as(
        "mediaInfo"
      )
    )
    .where("rep.edition_identity_id", "=", editionId)
    .orderBy("part.id")
    .limit(101)
    .execute();
}
const empty = (total: number, minimum: number): AudiobookAudioFacts => ({
  status: "unknown",
  codecs: [],
  channels: [],
  bitrateKbps: null,
  measuredParts: 0,
  totalParts: total,
  belowFloorParts: 0,
  warning: null,
  minimumBitrateKbps: minimum,
});

/** Current measured streams only. No ffprobe/file-byte reads or container-bitrate inference on GET. */
export async function audiobookAudioFacts(
  db: Db,
  editionId: string,
  representations: readonly { key: string; detail?: Record<string, unknown> }[],
  roots: () => RegisteredRoot[]
): Promise<Map<string, AudiobookAudioFacts>> {
  let policy = await readAudiobookAudioWarningPolicy(db);
  const selected = await parts(db, editionId);
  const result = new Map(
    representations.map((rep) => [
      rep.key,
      empty(
        typeof rep.detail?.partCount === "number" &&
          Number.isSafeInteger(rep.detail.partCount) &&
          rep.detail.partCount >= 0
          ? rep.detail.partCount
          : 0,
        policy.minimumBitrateKbps
      ),
    ])
  );
  if (selected.length > 100) return result;
  const ids = [...new Set(selected.flatMap((part) => (part.assetId ? [part.assetId] : [])))];
  if (!ids.length) return result;
  const claims = await db
    .selectFrom("ownership_claims as c")
    .innerJoin("physical_files as p", "p.id", "c.physical_file_id")
    .select(["c.owner_ref", "c.path", "p.device_id", "p.inode", "p.size_bytes"])
    .where("c.owner_kind", "=", "library")
    .where("c.active", "=", 1)
    .where("c.owner_ref", "in", ids)
    .orderBy("c.owner_ref")
    .orderBy("c.id")
    .limit(101)
    .execute();
  if (claims.length > 100) return result;
  const rootRevision = JSON.stringify(roots());
  const measured = new Map<string, { partId: string; streams: Stream[] }[]>();
  for (const part of selected) {
    if (
      part.declaredPartCount !== result.get(part.representation_id)?.totalParts ||
      selected.filter(
        (entry) =>
          entry.representation_id === part.representation_id && entry.assetId === part.assetId
      ).length !== 1
    )
      continue;
    if (
      part.status !== "present" ||
      !part.assetId ||
      !part.path ||
      part.missing_since !== null ||
      !part.device_id ||
      !part.inode ||
      !part.mtime ||
      !part.mediaInfo ||
      (part.post_processing_until !== null &&
        (!Number.isFinite(Date.parse(part.post_processing_until)) ||
          Date.parse(part.post_processing_until) > Date.now()))
    )
      continue;
    try {
      const raw: unknown = JSON.parse(part.mediaInfo);
      const parsed = analysisSchema.safeParse(raw);
      if (!parsed.success || parsed.data.audio.some((stream) => stream.codec === "unknown"))
        continue;
      const witness = parsed.data.sourceIdentity;
      if (
        witness.deviceId !== part.device_id ||
        witness.inode !== part.inode ||
        witness.sizeBytes !== Number(part.size_bytes) ||
        witness.mtime !== part.mtime
      )
        continue;
      const owned = claims.filter((claim) => claim.owner_ref === part.assetId);
      if (
        owned.length !== 1 ||
        owned[0]!.path !== part.path ||
        owned[0]!.device_id !== part.device_id ||
        owned[0]!.inode !== part.inode ||
        Number(owned[0]!.size_bytes) !== Number(part.size_bytes)
      )
        continue;
      const scope = roots();
      const source = await containPath(
        part.path,
        scope.filter((root) => root.kind === "library" && root.domain === "audiobook")
      );
      let privatePath = false;
      for (const root of scope.filter(
        (root) => root.id === ADULT_ROOT_ID || root.domain === "adult"
      ))
        if (isWithin(await realPathAllowingMissing(root.path), source.realPath)) privatePath = true;
      if (privatePath) continue;
      const stat = await lstat(part.path, { bigint: true });
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        String(stat.dev) !== witness.deviceId ||
        String(stat.ino) !== witness.inode ||
        Number(stat.size) !== witness.sizeBytes ||
        String(stat.mtimeNs) !== witness.mtimeNs ||
        String(stat.ctimeNs) !== witness.ctimeNs
      )
        continue;
      const rows = measured.get(part.representation_id) ?? [];
      rows.push({ partId: part.id, streams: parsed.data.audio });
      measured.set(part.representation_id, rows);
    } catch {
      /* Unavailable/changed/unsupported evidence stays unknown. */
    }
  }
  if (
    JSON.stringify(await parts(db, editionId)) !== JSON.stringify(selected) ||
    rootRevision !== JSON.stringify(roots())
  )
    return result;
  const finalClaims = await db
    .selectFrom("ownership_claims as c")
    .innerJoin("physical_files as p", "p.id", "c.physical_file_id")
    .select(["c.owner_ref", "c.path", "p.device_id", "p.inode", "p.size_bytes"])
    .where("c.owner_kind", "=", "library")
    .where("c.active", "=", 1)
    .where("c.owner_ref", "in", ids)
    .orderBy("c.owner_ref")
    .orderBy("c.id")
    .limit(101)
    .execute();
  if (JSON.stringify(finalClaims) !== JSON.stringify(claims)) return result;
  policy = await readAudiobookAudioWarningPolicy(db);
  for (const [rep, facts] of result) {
    facts.minimumBitrateKbps = policy.minimumBitrateKbps;
    const current = measured.get(rep) ?? [];
    const streams = current.flatMap((part) => part.streams);
    facts.measuredParts = current.length;
    facts.codecs = [...new Set(streams.map((stream) => stream.codec))].sort();
    facts.channels = [
      ...new Set(streams.flatMap((stream) => (stream.channels === null ? [] : [stream.channels]))),
    ].sort((a, b) => a - b);
    const rates = streams.flatMap((stream) =>
      stream.bitrate === undefined ? [] : [stream.bitrate / 1000]
    );
    facts.bitrateKbps = rates.length ? { min: Math.min(...rates), max: Math.max(...rates) } : null;
    facts.belowFloorParts =
      policy.minimumBitrateKbps === 0
        ? 0
        : current.filter((part) =>
            part.streams.some(
              (stream) =>
                audioCodecQualityTier(stream.codec) === "lossy" &&
                stream.bitrate !== undefined &&
                stream.bitrate < policy.minimumBitrateKbps * 1000
            )
          ).length;
    facts.warning = facts.belowFloorParts ? "below_configured_floor" : null;
    facts.status =
      current.length === 0
        ? "unknown"
        : current.length === facts.totalParts &&
            streams.every((stream) => stream.channels !== null && stream.bitrate !== undefined)
          ? "complete"
          : "partial";
  }
  return result;
}
