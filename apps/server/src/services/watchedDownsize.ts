import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, sql, type Db, type Selectable, type FileAssetsTable } from "@mediarr/database";
import {
  RepresentationProfileRepository,
  withRepresentationWrite,
  normalizeRepresentationLifecycle,
  type RepresentationProfileView,
  type RepresentationSlot,
} from "@mediarr/domain";
import { QUALITIES } from "@mediarr/release-engine";
import {
  capturePlacementIdentity,
  containPath,
  isWithin,
  realPathAllowingMissing,
  type PlacementIdentity,
  type RegisteredRoot,
} from "@mediarr/storage";
import { videoClaimIdentityDigest } from "@mediarr/acquisition";
import { analysisPlacementIdentity } from "./videoAudioLanguageClaim.js";
import { resolveRepresentationRetentionCandidate } from "./representationLifecycle.js";
import { retentionHoldForAsset } from "./representationRetentionControl.js";
import { videoLibraryVisibilityPredicate } from "./videoLibraryFilters.js";
import { renameBindings } from "./renameEvidence.js";

const PREFIX = "video.watchedDownsize.",
  DAY = 86400_000;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const slotKey = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value === value.trim() && !/[\u0000-\u001f\u007f-\u009f]/u.test(value));
const ruleSchema = z
  .object({
    version: z.literal(1),
    enabled: z.boolean(),
    sourceSlotKey: slotKey.nullable(),
    targetSlotKey: slotKey.nullable(),
  })
  .strict();
export const watchedDownsizeBody = ruleSchema
  .omit({ version: true })
  .extend({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();
type Rule = z.infer<typeof ruleSchema>;
type Asset = Pick<
  Selectable<FileAssetsTable>,
  | "id"
  | "path"
  | "size_bytes"
  | "mtime"
  | "device_id"
  | "inode"
  | "import_quality"
  | "missing_since"
  | "post_processing_until"
  | "media_info"
>;
type Quality = { id: string; items: string; cutoff: string; updated_at: string };
const proofSchema = z
  .object({
    version: z.literal(1),
    profileId: z.string().uuid(),
    sourceRepresentationId: z.string().uuid(),
    sourceFileAssetId: z.string().uuid(),
    targetRepresentationId: z.string().uuid(),
    targetFileAssetId: z.string().uuid(),
    resourceRef: z.string().regex(/^(movie|episode):[0-9a-f-]{36}$/),
    ruleRevision: z.string().regex(/^[a-f0-9]{64}$/),
    bindingDigest: z.string().regex(/^[a-f0-9]{64}$/),
    targetReceiptDigest: z.string().regex(/^[a-f0-9]{64}$/),
    sourceIdentity: z.unknown(),
    targetIdentity: z.unknown(),
  })
  .strict();
/** Server-only journal evidence. Browser input supplies selection IDs/review revision, never this proof. */
export interface WatchedDownsizeProof extends Omit<
  z.infer<typeof proofSchema>,
  "sourceIdentity" | "targetIdentity"
> {
  sourceIdentity: PlacementIdentity;
  targetIdentity: PlacementIdentity;
}
function conflict(message: string): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}
function identityEqual(a: PlacementIdentity | null, b: PlacementIdentity | null): boolean {
  return a !== null && b !== null && hash(a) === hash(b);
}
function parseProof(value: unknown): WatchedDownsizeProof {
  const parsed = proofSchema.parse(value),
    sourceIdentity = analysisPlacementIdentity(parsed.sourceIdentity),
    targetIdentity = analysisPlacementIdentity(parsed.targetIdentity);
  if (!sourceIdentity || !targetIdentity)
    conflict("The reviewed downsize identity is unavailable.");
  return { ...parsed, sourceIdentity, targetIdentity };
}
export function watchedDownsizeProofDigest(value: unknown): string {
  return hash(parseProof(value));
}

async function context(db: Db, profileId: string) {
  const profile = await new RepresentationProfileRepository(db).get(profileId);
  if (!profile || !["movie", "series"].includes(profile.domain))
    throw new AppError(ErrorCode.NOT_FOUND, "Video version setup not found.", 404);
  const stored = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", `${PREFIX}${profileId}`)
    .executeTakeFirst();
  const parsed = (() => {
    try {
      return ruleSchema.safeParse(
        JSON.parse(
          stored?.value ?? '{"version":1,"enabled":false,"sourceSlotKey":null,"targetSlotKey":null}'
        )
      );
    } catch {
      return null;
    }
  })();
  const rule: Rule = parsed?.success
    ? parsed.data
    : { version: 1, enabled: false, sourceSlotKey: null, targetSlotKey: null };
  const source = profile.slots.find((slot) => slot.key === rule.sourceSlotKey),
    target = profile.slots.find((slot) => slot.key === rule.targetSlotKey);
  const qualityIds = [
    ...new Set(
      [source?.qualityProfileId, target?.qualityProfileId].filter((id): id is string => !!id)
    ),
  ];
  const qualities = qualityIds.length
    ? await db
        .selectFrom("quality_profiles")
        .select(["id", "items", "cutoff", "updated_at"])
        .where("id", "in", qualityIds)
        .execute()
    : [];
  const revision = hash([
    stored?.value ?? null,
    profile,
    qualities.sort((a, b) => a.id.localeCompare(b.id)),
  ]);
  const targetQuality = qualities.find((quality) => quality.id === target?.qualityProfileId);
  let reason: string | null = parsed?.success ? null : "invalid-rule";
  if (rule.enabled) {
    if (
      !source ||
      !target ||
      source.key === target.key ||
      !source.rootFolderId ||
      !target.rootFolderId ||
      !source.qualityProfileId ||
      !target.qualityProfileId ||
      !qualities.some((quality) => quality.id === source.qualityProfileId)
    )
      reason = "explicit-version-slots-required";
    else if (!is1080Policy(targetQuality)) reason = "explicit-1080p-target-required";
    else if (
      profile.slots.some(
        (other) =>
          other.key !== target.key &&
          [target.key, target.clientTag ?? target.key].some(
            (alias) => other.key === alias || (other.clientTag ?? other.key) === alias
          )
      )
    )
      reason = "ambiguous-version-selector";
    else if (
      normalizeRepresentationLifecycle(source.lifecycle).retention.mode !== "managed" ||
      !normalizeRepresentationLifecycle(source.lifecycle).retention.requireWatched
    )
      reason = "managed-watched-retention-required";
  }
  return { profile, rule, source, target, qualities, revision, valid: reason === null, reason };
}
function is1080Policy(quality: Quality | undefined): boolean {
  if (!quality) return false;
  try {
    const items: unknown = JSON.parse(quality.items);
    return (
      Array.isArray(items) &&
      items.length > 0 &&
      new Set(items).size === items.length &&
      items.every(
        (item) =>
          typeof item === "string" &&
          (QUALITIES as readonly string[]).includes(item) &&
          item.endsWith("-1080p")
      ) &&
      items.includes(quality.cutoff)
    );
  } catch {
    return false;
  }
}
export async function readWatchedDownsizeSettings(db: Db, profileId: string) {
  const current = await context(db, profileId);
  return {
    profileId,
    enabled: current.rule.enabled,
    valid: current.valid,
    reason: current.reason,
    sourceSlotKey: current.rule.sourceSlotKey,
    targetSlotKey: current.rule.targetSlotKey,
    revision: current.revision,
    watchScope: "current-recorded-media-server-file" as const,
    workflow: "separate-slot-then-reviewed-retention" as const,
    automaticDeletion: false as const,
  };
}
export async function saveWatchedDownsizeSettings(
  db: Db,
  profileId: string,
  input: unknown,
  authorize: (trx: Db) => Promise<void>
) {
  const body = watchedDownsizeBody.parse(input);
  return db.transaction().execute(async (trx) => {
    await authorize(trx);
    return withRepresentationWrite(trx, async (locked) => {
      const old = await context(locked, profileId);
      if (old.revision !== body.expectedRevision)
        conflict("Version setup or downsize rule changed; review it again.");
      const value = JSON.stringify({
        version: 1,
        enabled: body.enabled,
        sourceSlotKey: body.sourceSlotKey,
        targetSlotKey: body.targetSlotKey,
      });
      await locked
        .insertInto("app_settings")
        .values({ key: `${PREFIX}${profileId}`, value, updated_at: nowIso() })
        .onConflict((oc) => oc.column("key").doUpdateSet({ value, updated_at: nowIso() }))
        .execute();
      const next = await context(locked, profileId);
      if (!next.valid) conflict(`The downsize rule requires review: ${next.reason}.`);
      await authorize(locked);
      return readWatchedDownsizeSettings(locked, profileId);
    });
  });
}
interface Binding {
  representation_id: string;
  file_asset_id: string | null;
  item_id: string;
  parent_id: string;
  edition_id: string | null;
  root_folder_id: string | null;
  quality_profile_id: string | null;
  slot_key: string;
  title: string;
  monitored: number;
}
async function bindings(
  db: Db,
  profile: RepresentationProfileView,
  slot: RepresentationSlot,
  adult: boolean,
  input: {
    representationId?: string;
    itemId?: string;
    after?: string;
    limit: number;
    singleFileOnly?: boolean;
  }
): Promise<Binding[]> {
  const where = input.representationId
    ? sql`r.id=${input.representationId}`
    : input.itemId
      ? sql`${sql.ref(profile.domain === "movie" ? "movies.identity_id" : "episodes.identity_id")}=${input.itemId}`
      : sql`r.id>${input.after ?? ""}`;
  return profile.domain === "movie"
    ? (
        await sql<Binding>`select r.id representation_id,rf.file_asset_id,movies.identity_id item_id,movies.identity_id parent_id,e.id edition_id,r.root_folder_id,r.quality_profile_id,r.slot_key,movies.title,r.monitored
    from movie_representations r join movie_editions e on e.id=r.edition_id join movies on movies.identity_id=e.movie_identity_id left join movie_representation_files rf on rf.representation_id=r.id
    where r.slot_key=${slot.key} and movies.monitored=1 and e.is_default=1 and (select count(*) from movie_editions d where d.movie_identity_id=movies.identity_id and d.is_default=1)=1
      and (movies.representation_profile_id=${profile.id} or (movies.representation_profile_id is null and ${profile.isDefault ? 1 : 0}=1)) and (${input.singleFileOnly ? 1 : 0}=0 or (select count(*) from movie_representation_files counted where counted.representation_id=r.id)=1) and ${where} and ${videoLibraryVisibilityPredicate("movie", adult)} order by r.id,rf.file_asset_id limit ${input.limit}`.execute(
          db
        )
      ).rows
    : (
        await sql<Binding>`select r.id representation_id,rf.file_asset_id,episodes.identity_id item_id,series.identity_id parent_id,cast(null as text) edition_id,r.root_folder_id,r.quality_profile_id,r.slot_key,series.title,r.monitored
    from episode_representations r join episodes on episodes.identity_id=r.episode_identity_id join series on series.identity_id=episodes.series_identity_id left join episode_representation_files rf on rf.representation_id=r.id
    where r.slot_key=${slot.key} and series.monitored=1 and episodes.monitored=1 and not exists(select 1 from seasons where seasons.series_identity_id=series.identity_id and seasons.season_number=episodes.season_number and seasons.monitored=0)
      and (series.representation_profile_id=${profile.id} or (series.representation_profile_id is null and ${profile.isDefault ? 1 : 0}=1)) and (${input.singleFileOnly ? 1 : 0}=0 or (select count(*) from episode_representation_files counted where counted.representation_id=r.id)=1) and ${where} and ${videoLibraryVisibilityPredicate("series", adult)} order by r.id,rf.file_asset_id limit ${input.limit}`.execute(
          db
        )
      ).rows;
}
/** Indexed candidates only. GET performs no filesystem/provider work and grants no recycle authority. */
export async function watchedDownsizeProposals(
  db: Db,
  profileId: string,
  adult: boolean,
  input: { after?: string; limit?: number } = {}
) {
  const current = await context(db, profileId),
    limit = Math.max(1, Math.min(25, Math.trunc(input.limit ?? 25)));
  if (!current.rule.enabled || !current.valid || !current.source)
    return {
      proposals: [],
      nextCursor: null,
      complete: true,
      scanned: 0,
      requiresFreshReview: true,
      reason: current.reason,
    };
  let after = "";
  if (input.after) {
    try {
      if (input.after.length > 2000) throw Error();
      const cursor = z
        .object({
          version: z.literal(1),
          profileId: z.string().uuid(),
          revision: z.string(),
          after: z.string().uuid(),
        })
        .strict()
        .parse(JSON.parse(Buffer.from(input.after, "base64url").toString()));
      if (cursor.profileId !== profileId || cursor.revision !== current.revision) throw Error();
      after = cursor.after;
    } catch {
      conflict("Downsize cursor changed; restart this review.");
    }
  }
  const rows = await bindings(db, current.profile, current.source, adult, {
      after,
      limit: 201,
      singleFileOnly: true,
    }),
    proposals = [];
  const ids = rows.flatMap((row) => (row.file_asset_id ? [row.file_asset_id] : []));
  const assets = ids.length
    ? new Map(
        (
          await db
            .selectFrom("file_assets")
            .select(["id", "import_quality", "missing_since"])
            .where("id", "in", ids)
            .execute()
        ).map((asset) => [asset.id, asset])
      )
    : new Map();
  const playedIds = ids.length
    ? new Set(
        (
          await db
            .selectFrom("media_server_play_states as s")
            .innerJoin("integrations as i", "i.id", "s.integration_id")
            .select("s.file_asset_id")
            .distinct()
            .where("i.enabled", "=", 1)
            .where("s.played", "=", 1)
            .where("s.file_asset_id", "in", ids)
            .execute()
        ).map((row) => row.file_asset_id)
      )
    : new Set<string>();
  let scanned = 0,
    last = after;
  for (const binding of rows.slice(0, 200)) {
    scanned++;
    last = binding.representation_id;
    if (!binding.file_asset_id || binding.monitored !== 1) continue;
    const asset = assets.get(binding.file_asset_id);
    if (
      asset?.import_quality !== "Remux-2160p" ||
      asset.missing_since !== null ||
      !playedIds.has(binding.file_asset_id)
    )
      continue;
    proposals.push({
      sourceRepresentationId: binding.representation_id,
      sourceFileAssetId: binding.file_asset_id,
      resourceRef: `${current.profile.domain === "movie" ? "movie" : "episode"}:${binding.item_id}`,
      title: binding.title,
      targetSlotKey: current.target!.key,
      state: "requires-current-review" as const,
    });
    if (proposals.length >= limit) break;
  }
  const more = scanned < rows.length;
  return {
    proposals,
    nextCursor:
      more && last
        ? Buffer.from(
            JSON.stringify({ version: 1, profileId, revision: current.revision, after: last })
          ).toString("base64url")
        : null,
    complete: !more,
    scanned,
    requiresFreshReview: true as const,
    reason: null,
  };
}
async function assetFor(db: Db, binding: Binding): Promise<Asset> {
  if (!binding.file_asset_id) conflict("The selected version has no proven current file.");
  const asset = await db
    .selectFrom("file_assets")
    .select([
      "id",
      "path",
      "size_bytes",
      "mtime",
      "device_id",
      "inode",
      "import_quality",
      "missing_since",
      "post_processing_until",
      sql<string | null>`case when length(media_info)<=65536 then media_info else null end`.as(
        "media_info"
      ),
    ])
    .where("id", "=", binding.file_asset_id)
    .executeTakeFirst();
  if (
    !asset ||
    asset.missing_since !== null ||
    (asset.post_processing_until !== null &&
      (!Number.isFinite(Date.parse(asset.post_processing_until)) ||
        asset.post_processing_until > nowIso())) ||
    !Number.isSafeInteger(Number(asset.size_bytes)) ||
    Number(asset.size_bytes) <= 0
  )
    conflict("The selected version requires current file review.");
  return asset;
}
function analysis(asset: Asset): {
  identity: PlacementIdentity;
  width: number;
  height: number;
  analyzedAt: string;
} {
  try {
    if (!asset.media_info || Buffer.byteLength(asset.media_info) > 65536) throw Error();
    const info = JSON.parse(asset.media_info),
      identity = analysisPlacementIdentity(info.sourceIdentity);
    if (
      !identity ||
      identity.deviceId !== asset.device_id ||
      identity.inode !== asset.inode ||
      identity.sizeBytes !== Number(asset.size_bytes) ||
      identity.mtime !== asset.mtime ||
      typeof info.analyzedAt !== "string" ||
      info.analyzedAt.length > 40 ||
      !Number.isFinite(Date.parse(info.analyzedAt)) ||
      new Date(info.analyzedAt).toISOString() !== info.analyzedAt ||
      Date.parse(info.analyzedAt) > Date.now() ||
      !Number.isInteger(info.video?.width) ||
      !Number.isInteger(info.video?.height) ||
      info.video.width <= 0 ||
      info.video.height <= 0 ||
      info.video.width > 16384 ||
      info.video.height > 16384
    )
      throw Error();
    return {
      identity,
      width: info.video.width,
      height: info.video.height,
      analyzedAt: info.analyzedAt,
    };
  } catch {
    return conflict("The version needs current identity-bound video analysis.");
  }
}
function fileView(asset: Asset, technical: ReturnType<typeof analysis>) {
  const name = path.basename(asset.path);
  return {
    fileAssetId: asset.id,
    fileName:
      name && name.length <= 255 && !/[\\/\u0000-\u001f\u007f-\u009f]/u.test(name) ? name : null,
    bytes: Number(asset.size_bytes),
    width: technical.width,
    height: technical.height,
    analyzedAt: technical.analyzedAt,
    importQualityClaim: asset.import_quality,
  };
}
async function currentFile(
  db: Db,
  roots: RegisteredRoot[],
  binding: Binding,
  slot: RepresentationSlot,
  domain: string,
  asset: Asset
) {
  if (
    !slot.rootFolderId ||
    binding.root_folder_id !== slot.rootFolderId ||
    binding.quality_profile_id !== slot.qualityProfileId
  )
    conflict("Version root or quality assignment changed.");
  const root = await db
    .selectFrom("root_folders")
    .selectAll()
    .where("id", "=", slot.rootFolderId)
    .where("domain", "=", domain)
    .executeTakeFirst();
  if (!root) conflict("Configured version root is unavailable.");
  const safeRoots = roots.filter(
    (root) => root.kind === "library" && root.domain === domain && root.writable
  );
  try {
    const contained = await containPath(asset.path, safeRoots);
    await containPath(asset.path, [
      { id: root.id, kind: "library", path: root.path, domain, writable: true },
    ]);
    for (const privateRoot of roots.filter(
      (root) => root.domain === "adult" || root.id === "library:adult"
    ))
      if (
        isWithin(path.resolve(privateRoot.path), path.resolve(asset.path)) ||
        isWithin(await realPathAllowingMissing(privateRoot.path), contained.realPath)
      )
        conflict("The version has a private or shared ownership boundary.");
    const observed = await capturePlacementIdentity(asset.path),
      technical = analysis(asset);
    if (!identityEqual(observed, technical.identity))
      conflict("The physical file changed after analysis.");
    const claims = (
      await sql<{
        owner_kind: string;
        owner_ref: string;
        path: string;
      }>`select c.owner_kind,c.owner_ref,c.path from ownership_claims c join physical_files p on p.id=c.physical_file_id where c.active=1 and p.device_id=${observed!.deviceId} and p.inode=${observed!.inode} limit 101`.execute(
        db
      )
    ).rows;
    if (
      claims.length !== 1 ||
      claims[0]!.owner_kind !== "library" ||
      claims[0]!.owner_ref !== asset.id ||
      claims[0]!.path !== asset.path
    )
      conflict("The file has missing, additional or ambiguous current ownership.");
    const owners = (
      await sql<{
        kind: string;
        parent_id: string;
        item_id: string;
        edition_id: string | null;
        representation_id: string | null;
      }>`
      select 'movie' kind,e.movie_identity_id parent_id,e.movie_identity_id item_id,e.id edition_id,r.id representation_id from movie_representation_files f join movie_representations r on r.id=f.representation_id join movie_editions e on e.id=r.edition_id where f.file_asset_id=${asset.id}
      union all select 'movie',e.movie_identity_id,e.movie_identity_id,e.id,cast(null as text) from movie_edition_files f join movie_editions e on e.id=f.edition_id where f.file_asset_id=${asset.id}
      union all select 'series',e.series_identity_id,e.identity_id,cast(null as text),r.id from episode_representation_files f join episode_representations r on r.id=f.representation_id join episodes e on e.identity_id=r.episode_identity_id where f.file_asset_id=${asset.id}
      union all select 'series',e.series_identity_id,e.identity_id,cast(null as text),cast(null as text) from episode_file_mappings f join episodes e on e.identity_id=f.episode_identity_id where f.file_asset_id=${asset.id} limit 101`.execute(
        db
      )
    ).rows;
    if (
      !owners.length ||
      owners.length > 100 ||
      owners.some(
        (owner) =>
          owner.kind !== domain ||
          owner.parent_id !== binding.parent_id ||
          owner.item_id !== binding.item_id ||
          owner.edition_id !== binding.edition_id ||
          (owner.representation_id !== null &&
            owner.representation_id !== binding.representation_id)
      )
    )
      conflict("The version has shared or ambiguous canonical owners.");
    const canonicalBinding = await renameBindings(db, asset.id, `${domain}:${binding.parent_id}`);
    return {
      identity: observed!,
      technical,
      canonicalBinding: hash(canonicalBinding),
      root: { id: root.id, path: root.path },
      registeredRoots: safeRoots.map((root) => [root.id, root.path]).sort(),
    };
  } catch (error) {
    if (error instanceof AppError) throw error;
    return conflict("The version cannot be proven inside its current registered root.");
  }
}
async function watched(db: Db, asset: Asset) {
  const rows = await db
    .selectFrom("media_server_play_states as s")
    .innerJoin("integrations as i", "i.id", "s.integration_id")
    .select([
      "s.integration_id",
      "s.played",
      "s.last_played_at",
      "s.observed_at",
      "s.file_size_bytes",
      "s.file_mtime",
    ])
    .where("i.enabled", "=", 1)
    .where("s.file_asset_id", "=", asset.id)
    .orderBy("s.integration_id")
    .limit(101)
    .execute();
  if (
    !rows.length ||
    rows.length > 100 ||
    rows.some(
      (row) =>
        row.played !== 1 ||
        Number(row.file_size_bytes) !== Number(asset.size_bytes) ||
        row.file_mtime !== asset.mtime ||
        !row.last_played_at ||
        !Number.isFinite(Date.parse(row.last_played_at)) ||
        !Number.isFinite(Date.parse(row.observed_at)) ||
        Date.parse(row.observed_at) > Date.now() ||
        Date.parse(row.observed_at) < Date.now() - 14 * DAY ||
        Date.parse(row.last_played_at) > Date.parse(row.observed_at)
    )
  )
    conflict("Current recorded media-server watch evidence is missing, stale, mixed or unbound.");
  return rows.map((row) => [
    row.integration_id,
    row.played,
    row.last_played_at,
    row.file_size_bytes,
    row.file_mtime,
  ]);
}
async function importedTarget(
  db: Db,
  asset: Asset,
  identity: PlacementIdentity,
  resourceRef: string
) {
  const receipt = await db
    .selectFrom("video_file_release_claims")
    .select((eb) => [
      eb.fn.countAll<number>().as("n"),
      sql<string>`min(grab_id || ':' || import_plan_id || ':' || release_digest || ':' || recorded_at)`.as(
        "first"
      ),
      sql<string>`max(grab_id || ':' || import_plan_id || ':' || release_digest || ':' || recorded_at)`.as(
        "last"
      ),
    ])
    .where("file_asset_id", "=", asset.id)
    .where("source_digest", "=", videoClaimIdentityDigest(identity))
    .where("source_identity", "=", JSON.stringify(identity))
    .where("resource_ref", "=", resourceRef)
    .executeTakeFirstOrThrow();
  if (
    !Number.isSafeInteger(Number(receipt.n)) ||
    Number(receipt.n) < 1 ||
    !receipt.first ||
    !receipt.last
  )
    conflict("A successful import of this exact current replacement is not proven.");
  return hash(receipt);
}
export async function reviewWatchedDownsize(
  db: Db,
  roots: RegisteredRoot[],
  profileId: string,
  sourceRepresentationId: string,
  adult: boolean
) {
  const current = await context(db, profileId);
  if (!current.rule.enabled || !current.valid || !current.source || !current.target)
    conflict("An enabled, current downsize rule is required.");
  const sources = await bindings(db, current.profile, current.source, adult, {
    representationId: sourceRepresentationId,
    limit: 3,
  });
  if (sources.length !== 1 || !sources[0]!.file_asset_id || sources[0]!.monitored !== 1)
    conflict("The original is not one unambiguous canonical version file.");
  const source = sources[0]!,
    sourceAsset = await assetFor(db, source);
  if (sourceAsset.import_quality !== "Remux-2160p")
    conflict("The original has no recorded 2160p-remux claim.");
  const sourceFile = await currentFile(
    db,
    roots,
    source,
    current.source,
    current.profile.domain,
    sourceAsset
  );
  if (sourceFile.technical.width < 3840 && sourceFile.technical.height < 2160)
    conflict("Current video analysis does not confirm the original's UHD dimensions.");
  const watchedFacts = await watched(db, sourceAsset);
  if (await retentionHoldForAsset(db, sourceAsset.id))
    conflict("The original has current retention protection.");
  const protectedRow = await db
    .selectFrom("video_upgrade_protection")
    .select("protected")
    .where("kind", "=", current.profile.domain as "movie" | "series")
    .where("parent_id", "=", source.parent_id)
    .executeTakeFirst();
  if (protectedRow?.protected === 1) conflict("The original is protected from replacement.");
  const resourceRef = `${current.profile.domain === "movie" ? "movie" : "episode"}:${source.item_id}`;
  const targets = await bindings(db, current.profile, current.target, adult, {
    itemId: source.item_id,
    limit: 3,
  });
  const base = {
    profileId,
    sourceRepresentationId,
    sourceFileAssetId: sourceAsset.id,
    resourceRef,
    title: source.title,
    targetSlotKey: current.target.key,
    watchScope: "current-recorded-media-server-file" as const,
    immediateFreedBytes: 0,
    sourceBytes: Number(sourceAsset.size_bytes),
    sourceFile: fileView(sourceAsset, sourceFile.technical),
    purgeYieldBytes: null,
    requiresConfirmation: true as const,
  };
  if (!targets.length || (targets.length === 1 && targets[0]!.file_asset_id === null))
    return {
      view: {
        ...base,
        state: "needs-target" as const,
        revision: hash([current.revision, source, sourceFile, watchedFacts]),
        search: {
          resourceRef,
          representationSlotKey: current.target.key,
          representationTag: current.target.key,
        },
        targetBytes: null,
        targetFile: null,
        copySizeReductionBytes: null,
      },
      proof: null,
    };
  if (targets.length !== 1 || !targets[0]!.file_asset_id || targets[0]!.monitored !== 1)
    conflict("The replacement is not one unambiguous canonical version file.");
  const target = targets[0]!,
    targetAsset = await assetFor(db, target),
    targetFile = await currentFile(
      db,
      roots,
      target,
      current.target,
      current.profile.domain,
      targetAsset
    );
  if (
    !targetAsset.import_quality?.endsWith("-1080p") ||
    !JSON.parse(
      current.qualities.find((quality) => quality.id === current.target!.qualityProfileId)!.items
    ).includes(targetAsset.import_quality) ||
    targetFile.technical.width > 1920 ||
    targetFile.technical.height > 1080 ||
    (targetFile.technical.width < 1900 && targetFile.technical.height < 1080) ||
    Number(targetAsset.size_bytes) >= Number(sourceAsset.size_bytes) ||
    targetAsset.id === sourceAsset.id ||
    (targetFile.identity.deviceId === sourceFile.identity.deviceId &&
      targetFile.identity.inode === sourceFile.identity.inode)
  )
    conflict("The current replacement is not a distinct, actually smaller 1080p copy.");
  const targetReceiptDigest = await importedTarget(
    db,
    targetAsset,
    targetFile.identity,
    resourceRef
  );
  const retirement = await resolveRepresentationRetentionCandidate(db, profileId, sourceAsset.id);
  if (
    !retirement ||
    retirement.representationId !== source.representation_id ||
    retirement.resourceRef !== resourceRef
  )
    conflict("Existing retention policy does not currently permit reviewing this original.");
  const bindingDigest = hash([
    current.revision,
    source,
    target,
    sourceFile,
    targetFile,
    watchedFacts,
    sourceAsset.import_quality,
    targetAsset.import_quality,
  ]);
  const proof: WatchedDownsizeProof = {
    version: 1,
    profileId,
    sourceRepresentationId,
    sourceFileAssetId: sourceAsset.id,
    targetRepresentationId: target.representation_id,
    targetFileAssetId: targetAsset.id,
    resourceRef,
    ruleRevision: current.revision,
    bindingDigest,
    targetReceiptDigest,
    sourceIdentity: sourceFile.identity,
    targetIdentity: targetFile.identity,
  };
  if (
    !identityEqual(await capturePlacementIdentity(sourceAsset.path), sourceFile.identity) ||
    !identityEqual(await capturePlacementIdentity(targetAsset.path), targetFile.identity)
  )
    conflict("A file changed while its replacement was reviewed.");
  return {
    view: {
      ...base,
      state: "ready-to-review-retirement" as const,
      revision: hash(proof),
      search: null,
      targetBytes: Number(targetAsset.size_bytes),
      targetFile: fileView(targetAsset, targetFile.technical),
      copySizeReductionBytes: Number(sourceAsset.size_bytes) - Number(targetAsset.size_bytes),
    },
    proof,
  };
}
/** Called by the owning deletion journal's late active fence, never only at proposal time. */
export async function assertWatchedDownsizeCurrent(
  db: Db,
  roots: RegisteredRoot[],
  input: unknown,
  options: { targetOnly?: boolean; adult?: boolean } = {}
): Promise<void> {
  const proof = parseProof(input);
  if (!options.targetOnly) {
    const current = await reviewWatchedDownsize(
      db,
      roots,
      proof.profileId,
      proof.sourceRepresentationId,
      options.adult === true
    );
    if (!current.proof || hash(current.proof) !== hash(proof))
      conflict("The reviewed original, replacement, ownership or rule changed.");
    return;
  }
  // Recovery evidence only: source bytes may already be recycled. This must never authorize an
  // unperformed recycle, nor prevent truthful source metadata completion after a completed journal.
  const current = await context(db, proof.profileId);
  if (!current.target) conflict("Replacement configuration is unavailable for recovery review.");
  const matches = await bindings(db, current.profile, current.target, options.adult === true, {
    representationId: proof.targetRepresentationId,
    limit: 3,
  });
  const target = matches[0];
  if (
    matches.length !== 1 ||
    !target ||
    target.file_asset_id !== proof.targetFileAssetId ||
    `${current.profile.domain === "movie" ? "movie" : "episode"}:${target.item_id}` !==
      proof.resourceRef
  )
    conflict("The replacement's canonical binding changed.");
  const asset = await assetFor(db, target),
    file = await currentFile(db, roots, target, current.target, current.profile.domain, asset);
  if (
    !identityEqual(file.identity, proof.targetIdentity) ||
    (await importedTarget(db, asset, file.identity, proof.resourceRef)) !==
      proof.targetReceiptDigest
  )
    conflict("The replacement import or physical bytes changed.");
}
