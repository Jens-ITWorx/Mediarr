import { nowIso, sql, type Db, type VideoRootOverrideColumns } from "@mediarr/database";
import {
  RepresentationProfileRepository,
  type RepresentationProfileView,
  type RepresentationSlot,
} from "./representations.js";
import { withRepresentationWrite } from "./representation-write.js";
import { PolicyWriteConflict } from "./policy-errors.js";

export type VideoRootOwner = { domain: "movie" | "series"; id: string };
export type VideoRootOverride = Omit<VideoRootOverrideColumns, "updated_at">;
export interface EffectiveVideoRoots {
  configuredRootFolderId: string | null;
  placementRootFolderId: string | null;
  overrideRevision: number;
  primaryOverrideRevision: number;
  source: "item" | "profile";
  pendingMoveToken: string | null;
}
export class VideoRootOverrideError extends PolicyWriteConflict {
  constructor(message: string) {
    super(message);
    this.name = "VideoRootOverrideError";
  }
}

export function defaultVideoRoots(
  profile: RepresentationProfileView,
  slotKey: string,
  placement: "split" | "merged"
): EffectiveVideoRoots {
  const slot = profile.slots.find((entry) => entry.key === slotKey),
    primary = profile.slots[0];
  if (!slot || !primary) throw new VideoRootOverrideError("VIDEO_ROOT_SLOT_UNAVAILABLE");
  return {
    configuredRootFolderId: slot.rootFolderId,
    placementRootFolderId: placement === "merged" ? primary.rootFolderId : slot.rootFolderId,
    overrideRevision: 0,
    primaryOverrideRevision: 0,
    source: "profile",
    pendingMoveToken: null,
  };
}

export async function assertVideoRootTransitionIdle(db: Db, owner: VideoRootOwner): Promise<void> {
  const belongs = (table: "grabs" | "acquisition_delays") => {
    const ref = sql.ref(`${table}.resource_ref`);
    if (owner.domain === "movie") return sql<boolean>`${ref} = ${`movie:${owner.id}`}`;
    const season = `season:${owner.id}:`,
      seasons = `seasons:${owner.id}:`;
    return sql<boolean>`(${ref} = ${`series:${owner.id}`} OR substr(${ref},1,${season.length})=${season} OR substr(${ref},1,${seasons.length})=${seasons} OR EXISTS (SELECT 1 FROM episodes WHERE episodes.series_identity_id=${owner.id} AND ${ref}='episode:' || episodes.identity_id))`;
  };
  const grab = await db
    .selectFrom("grabs")
    .select("id")
    .where("status", "in", [
      "pending",
      "dispatching",
      "dispatch_unknown",
      "sent",
      "downloading",
      "completed",
      "reconciliation_required",
    ])
    .where(belongs("grabs"))
    .limit(1)
    .executeTakeFirst();
  const delay = await db
    .selectFrom("acquisition_delays")
    .select("id")
    .where("state", "in", ["pending", "running"])
    .where(belongs("acquisition_delays"))
    .limit(1)
    .executeTakeFirst();
  if (grab || delay) throw new VideoRootOverrideError("VIDEO_ROOT_ACQUISITION_WORK_ACTIVE");
}

const tables = (owner: VideoRootOwner) =>
  owner.domain === "movie"
    ? {
        overrides: "movie_representation_root_overrides" as const,
        items: "movies" as const,
        key: "movie_identity_id" as const,
      }
    : {
        overrides: "series_representation_root_overrides" as const,
        items: "series" as const,
        key: "series_identity_id" as const,
      };

export async function readVideoRootOverrides(
  db: Db,
  owner: VideoRootOwner
): Promise<VideoRootOverride[]> {
  const t = tables(owner);
  const rows = await db
    .selectFrom(t.overrides)
    .select([
      "slot_key",
      "root_folder_id",
      "revision",
      "pending_move_token",
      "previous_root_folder_id",
    ])
    .where(t.key, "=", owner.id)
    .orderBy("slot_key")
    .limit(101)
    .execute();
  if (
    rows.length > 100 ||
    rows.some(
      (row) =>
        !Number.isSafeInteger(row.revision) ||
        row.revision < 1 ||
        !row.slot_key ||
        (row.pending_move_token !== null && !/^[a-f0-9]{64}$/.test(row.pending_move_token))
    )
  )
    throw new VideoRootOverrideError("VIDEO_ROOT_OVERRIDE_CORRUPT");
  return rows;
}

export async function resolveVideoRoots(
  db: Db,
  owner: VideoRootOwner,
  profile: RepresentationProfileView,
  slotKey: string,
  placement: "split" | "merged",
  allowPendingMoveToken?: string
): Promise<EffectiveVideoRoots> {
  if (profile.domain !== owner.domain)
    throw new VideoRootOverrideError("VIDEO_ROOT_PROFILE_DOMAIN_MISMATCH");
  const slot = profile.slots.find((entry) => entry.key === slotKey),
    primary = profile.slots[0];
  if (!slot || !primary) throw new VideoRootOverrideError("VIDEO_ROOT_SLOT_UNAVAILABLE");
  const rows = await readVideoRootOverrides(db, owner);
  for (const row of rows) {
    if (
      !profile.slots.some((entry) => entry.key === row.slot_key) &&
      (row.root_folder_id !== null || row.pending_move_token !== null)
    )
      throw new VideoRootOverrideError("VIDEO_ROOT_OVERRIDE_SLOT_REMOVED");
    if (row.pending_move_token && row.pending_move_token !== allowPendingMoveToken)
      throw new VideoRootOverrideError("VIDEO_ROOT_MOVE_PENDING");
    if (row.root_folder_id !== null) {
      const root = await db
        .selectFrom("root_folders")
        .select("domain")
        .where("id", "=", row.root_folder_id)
        .executeTakeFirst();
      if (!root || root.domain !== owner.domain)
        throw new VideoRootOverrideError("VIDEO_ROOT_OVERRIDE_UNAVAILABLE");
    }
    if (placement === "merged" && row.slot_key !== primary.key && row.root_folder_id !== null)
      throw new VideoRootOverrideError("VIDEO_ROOT_SECONDARY_OVERRIDE_REQUIRES_SPLIT");
  }
  const own = rows.find((entry) => entry.slot_key === slot.key),
    first = rows.find((entry) => entry.slot_key === primary.key);
  const configuredRootFolderId = own?.root_folder_id ?? slot.rootFolderId;
  return {
    configuredRootFolderId,
    placementRootFolderId:
      placement === "merged"
        ? (first?.root_folder_id ?? primary.rootFolderId)
        : configuredRootFolderId,
    overrideRevision: own?.revision ?? 0,
    primaryOverrideRevision: first?.revision ?? 0,
    source: own?.root_folder_id ? "item" : "profile",
    pendingMoveToken:
      rows.find((row) => row.pending_move_token !== null)?.pending_move_token ?? null,
  };
}

export async function assertVideoRootProfileWritable(
  db: Db,
  input: {
    id: string;
    domain: string;
    isDefault: boolean;
    nextSlots?: readonly RepresentationSlot[];
    becomesDefault?: boolean;
  }
): Promise<void> {
  const implicit = input.isDefault || input.becomesDefault;
  const rows =
    input.domain === "movie"
      ? await db
          .selectFrom("movie_representation_root_overrides")
          .innerJoin(
            "movies",
            "movies.identity_id",
            "movie_representation_root_overrides.movie_identity_id"
          )
          .select(["slot_key", "root_folder_id", "pending_move_token"])
          .where((eb) =>
            eb.or([
              eb("movies.representation_profile_id", "=", input.id),
              ...(implicit ? [eb("movies.representation_profile_id", "is", null)] : []),
            ])
          )
          .execute()
      : input.domain === "series"
        ? await db
            .selectFrom("series_representation_root_overrides")
            .innerJoin(
              "series",
              "series.identity_id",
              "series_representation_root_overrides.series_identity_id"
            )
            .select(["slot_key", "root_folder_id", "pending_move_token"])
            .where((eb) =>
              eb.or([
                eb("series.representation_profile_id", "=", input.id),
                ...(implicit ? [eb("series.representation_profile_id", "is", null)] : []),
              ])
            )
            .execute()
        : [];
  if (rows.some((row) => row.pending_move_token !== null))
    throw new VideoRootOverrideError("VIDEO_ROOT_MOVE_PENDING");
  if (
    input.nextSlots &&
    rows.some(
      (row) =>
        row.root_folder_id !== null && !input.nextSlots!.some((slot) => slot.key === row.slot_key)
    )
  )
    throw new VideoRootOverrideError("VIDEO_ROOT_OVERRIDE_SLOT_REMOVED");
}

export async function assertVideoPlacementWritable(
  db: Db,
  placement: "split" | "merged"
): Promise<void> {
  const movies = await db
    .selectFrom("movie_representation_root_overrides")
    .select(["movie_identity_id as id", "pending_move_token"])
    .where((eb) =>
      eb.or([eb("root_folder_id", "is not", null), eb("pending_move_token", "is not", null)])
    )
    .limit(1001)
    .execute();
  const series = await db
    .selectFrom("series_representation_root_overrides")
    .select(["series_identity_id as id", "pending_move_token"])
    .where((eb) =>
      eb.or([eb("root_folder_id", "is not", null), eb("pending_move_token", "is not", null)])
    )
    .limit(1001)
    .execute();
  if (movies.length + series.length > 1000)
    throw new VideoRootOverrideError("VIDEO_ROOT_CONFIGURATION_REVIEW_LIMIT");
  if ([...movies, ...series].some((row) => row.pending_move_token))
    throw new VideoRootOverrideError("VIDEO_ROOT_MOVE_PENDING");
  if (placement !== "merged") return;
  for (const [domain, rows] of [
    ["movie", movies],
    ["series", series],
  ] as const) {
    for (const id of new Set(rows.map((row) => row.id))) {
      const item = await db
        .selectFrom(domain === "movie" ? "movies" : "series")
        .select("representation_profile_id")
        .where("identity_id", "=", id)
        .executeTakeFirst();
      const profiles = new RepresentationProfileRepository(db);
      const profile = item
        ? item.representation_profile_id !== null
          ? await profiles.get(item.representation_profile_id)
          : await profiles.defaultFor(domain)
        : null;
      if (!profile?.slots[0]) throw new VideoRootOverrideError("VIDEO_ROOT_PROFILE_UNAVAILABLE");
      await resolveVideoRoots(db, { domain, id }, profile, profile.slots[0].key, placement);
    }
  }
}

export async function resolveVideoSlot(
  db: Db,
  owner: VideoRootOwner,
  profile: RepresentationProfileView,
  slotKey: string,
  allowPendingMoveToken?: string
): Promise<{ slot: RepresentationSlot; roots: EffectiveVideoRoots }> {
  const placement =
    (
      await db
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", "representation.placement")
        .executeTakeFirst()
    )?.value === "merged"
      ? "merged"
      : "split";
  const roots = await resolveVideoRoots(
    db,
    owner,
    profile,
    slotKey,
    placement,
    allowPendingMoveToken
  );
  return {
    slot: {
      ...profile.slots.find((entry) => entry.key === slotKey)!,
      rootFolderId: roots.configuredRootFolderId,
    },
    roots,
  };
}

/** Configuration -> item lock order matches assignment/admission. Never resets a revision on clear. */
export async function beginVideoRootOverride(
  db: Db,
  owner: VideoRootOwner,
  input: {
    slotKey: string;
    rootFolderId: string | null;
    expectedRevision: number;
    pendingMoveToken: string;
  }
): Promise<number> {
  if (
    !Number.isSafeInteger(input.expectedRevision) ||
    input.expectedRevision < 0 ||
    !/^[a-f0-9]{64}$/.test(input.pendingMoveToken)
  )
    throw new VideoRootOverrideError("VIDEO_ROOT_OVERRIDE_INVALID");
  return withRepresentationWrite(db, async (trx) => {
    const t = tables(owner);
    const item = await trx
      .updateTable(t.items)
      .set((eb) => ({ updated_at: eb.ref("updated_at") }))
      .where("identity_id", "=", owner.id)
      .executeTakeFirst();
    if (Number(item.numUpdatedRows) !== 1)
      throw new VideoRootOverrideError("VIDEO_ROOT_OWNER_UNAVAILABLE");
    await assertVideoRootTransitionIdle(trx, owner);
    const assignment = await trx
      .selectFrom(t.items)
      .select("representation_profile_id")
      .where("identity_id", "=", owner.id)
      .executeTakeFirstOrThrow();
    const profiles = new RepresentationProfileRepository(trx);
    const profile =
      assignment.representation_profile_id !== null
        ? await profiles.get(assignment.representation_profile_id)
        : await profiles.defaultFor(owner.domain);
    if (!profile || !profile.slots.some((slot) => slot.key === input.slotKey))
      throw new VideoRootOverrideError("VIDEO_ROOT_SLOT_UNAVAILABLE");
    const placement = await trx
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", "representation.placement")
      .executeTakeFirst();
    if (placement?.value === "merged" && input.slotKey !== profile.slots[0]?.key)
      throw new VideoRootOverrideError("VIDEO_ROOT_SECONDARY_OVERRIDE_REQUIRES_SPLIT");
    const rows = await readVideoRootOverrides(trx, owner),
      current = rows.find((row) => row.slot_key === input.slotKey);
    if (
      rows.some((row) => row.pending_move_token !== null) ||
      (current?.revision ?? 0) !== input.expectedRevision
    )
      throw new VideoRootOverrideError("VIDEO_ROOT_OVERRIDE_CONFLICT");
    if (input.rootFolderId !== null) {
      const root = await trx
        .selectFrom("root_folders")
        .select("domain")
        .where("id", "=", input.rootFolderId)
        .executeTakeFirst();
      if (!root || root.domain !== owner.domain)
        throw new VideoRootOverrideError("VIDEO_ROOT_OVERRIDE_UNAVAILABLE");
    }
    const revision = input.expectedRevision + 1;
    // Admission reserves the second monotonic revision needed by activation/cancellation.
    if (!Number.isSafeInteger(revision) || revision >= 2_147_483_647)
      throw new VideoRootOverrideError("VIDEO_ROOT_REVISION_EXHAUSTED");
    const values = {
      root_folder_id: input.rootFolderId,
      revision,
      pending_move_token: input.pendingMoveToken,
      previous_root_folder_id: current?.root_folder_id ?? null,
      updated_at: nowIso(),
    };
    if (current) {
      const updated = await trx
        .updateTable(t.overrides)
        .set(values)
        .where(t.key, "=", owner.id)
        .where("slot_key", "=", input.slotKey)
        .where("revision", "=", input.expectedRevision)
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows) !== 1)
        throw new VideoRootOverrideError("VIDEO_ROOT_OVERRIDE_CONFLICT");
    } else if (owner.domain === "movie")
      await trx
        .insertInto("movie_representation_root_overrides")
        .values({ ...values, movie_identity_id: owner.id, slot_key: input.slotKey })
        .execute();
    else
      await trx
        .insertInto("series_representation_root_overrides")
        .values({ ...values, series_identity_id: owner.id, slot_key: input.slotKey })
        .execute();
    return revision;
  });
}

/** Caller has proved all journals/objects settled (or all original sources intact for cancel). */
export async function settleVideoRootOverride(
  db: Db,
  owner: VideoRootOwner,
  slotKey: string,
  token: string,
  cancel = false
): Promise<void> {
  await withRepresentationWrite(db, async (db) => {
    const t = tables(owner);
    const row = (await readVideoRootOverrides(db, owner)).find(
      (entry) => entry.slot_key === slotKey
    );
    if (!row || row.pending_move_token !== token)
      throw new VideoRootOverrideError("VIDEO_ROOT_OVERRIDE_CONFLICT");
    const revision = row.revision + 1;
    if (revision > 2_147_483_647) throw new VideoRootOverrideError("VIDEO_ROOT_REVISION_EXHAUSTED");
    const result = await db
      .updateTable(t.overrides)
      .set({
        root_folder_id: cancel ? row.previous_root_folder_id : row.root_folder_id,
        previous_root_folder_id: null,
        pending_move_token: null,
        revision,
        updated_at: nowIso(),
      })
      .where(t.key, "=", owner.id)
      .where("slot_key", "=", slotKey)
      .where("revision", "=", row.revision)
      .where("pending_move_token", "=", token)
      .executeTakeFirst();
    if (Number(result.numUpdatedRows) !== 1)
      throw new VideoRootOverrideError("VIDEO_ROOT_OVERRIDE_CONFLICT");
  });
}
