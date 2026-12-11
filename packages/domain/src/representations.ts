import { randomUUID } from "node:crypto";
import { assertVideoRootProfileWritable } from "./video-root-overrides.js";
import {
  AudioRenditionTargetSchema,
  musicRenditionUpgradeCutoffSchema,
  type AudioRenditionTarget,
  type MusicRenditionUpgradeCutoff,
} from "@mediarr/contracts";
import type {
  Db,
  RepresentationProfilesTable,
  RepresentationStatus,
  RootFoldersTable,
} from "@mediarr/database";
import { lockQualityProfileReferences, nowIso } from "@mediarr/database";
import {
  RepresentationAssignmentError,
  nextRepresentationRevision,
  withRepresentationWrite,
  validateRepresentationProfileBindings,
} from "./representation-write.js";

/**
 * Representation model repositories (M17, ADR 0005). A Representation Profile names the slots a
 * monitored item should maintain; each slot has its own quality profile, root folder and client
 * routing tag. Root folders are first-class here. See docs/architecture/REPRESENTATION_MODEL.md.
 */

export interface RepresentationRetentionPolicy {
  /** `keep` is the safe default. `managed` only makes a representation eligible for lifecycle planning. */
  mode: "keep" | "managed";
  /** Minimum observed file age before a managed representation may enter its grace window. */
  minimumAgeDays: number;
  /**
   * Additional operator grace after minimum age. During this period the representation is visible as
   * aging toward retention but is not an actionable recycle candidate. Legacy profiles omit it and
   * normalize to zero, preserving their existing behavior.
   */
  gracePeriodDays?: number;
  /**
   * Keep a copy until a media server reports it watched (TODO 334). Legacy profiles omit it and
   * normalize to false. It only ever narrows what retention may offer, never widens it.
   */
  requireWatched?: boolean;
  /**
   * Offer a copy only while its storage pool is below its free-space reserve (TODO 334 storage
   * pressure). Legacy profiles omit it and normalize to false. It only ever narrows retention.
   */
  requireStoragePressure?: boolean;
}

export interface RepresentationLifecyclePolicy {
  /** Explicitly disable automatic subtitle wanted/search/place for this representation. */
  subtitlesEnabled: boolean;
  /** Null means use the installation's default language profile. */
  subtitleProfileId: string | null;
  /** Whether a successful import should request Plex/Jellyfin/Emby refresh. */
  publishToMediaServer: boolean;
  /** Whether a successful import should request Tdarr post-processing. */
  publishToTdarr: boolean;
  /** Read-only retention intent; destructive execution belongs to the R4 journal/tombstone boundary. */
  retention: RepresentationRetentionPolicy;
}

export const DEFAULT_REPRESENTATION_LIFECYCLE: Readonly<RepresentationLifecyclePolicy> =
  Object.freeze({
    subtitlesEnabled: true,
    subtitleProfileId: null,
    publishToMediaServer: true,
    publishToTdarr: true,
    retention: Object.freeze({
      mode: "keep" as const,
      minimumAgeDays: 30,
      gracePeriodDays: 0,
      requireWatched: false,
      requireStoragePressure: false,
    }),
  });

export function normalizeRepresentationLifecycle(
  lifecycle?: Partial<RepresentationLifecyclePolicy> | null
): RepresentationLifecyclePolicy {
  const retention = lifecycle?.retention;
  const minimumAgeDays = Number.isFinite(retention?.minimumAgeDays)
    ? Math.max(1, Math.floor(retention!.minimumAgeDays))
    : DEFAULT_REPRESENTATION_LIFECYCLE.retention.minimumAgeDays;
  const gracePeriodDays = Number.isFinite(retention?.gracePeriodDays)
    ? Math.max(0, Math.floor(retention!.gracePeriodDays!))
    : DEFAULT_REPRESENTATION_LIFECYCLE.retention.gracePeriodDays!;
  return {
    subtitlesEnabled: lifecycle?.subtitlesEnabled ?? true,
    subtitleProfileId: lifecycle?.subtitleProfileId ?? null,
    publishToMediaServer: lifecycle?.publishToMediaServer ?? true,
    publishToTdarr: lifecycle?.publishToTdarr ?? true,
    retention: {
      mode: retention?.mode === "managed" ? "managed" : "keep",
      minimumAgeDays,
      gracePeriodDays,
      requireWatched: retention?.requireWatched === true,
      requireStoragePressure: retention?.requireStoragePressure === true,
    },
  };
}

export interface RepresentationSlot {
  /** stable slot identity, e.g. "1080p", "2160p", "flac" */
  key: string;
  label: string;
  /** representation-specific quality profile (null → decision falls back to the default policy) */
  qualityProfileId: string | null;
  /** representation-specific root folder (null → domain default root) */
  rootFolderId: string | null;
  /** routing hint: selects download client + fills the {representation} category token */
  clientTag: string | null;
  /** the item is "complete" only when every required slot is filled */
  required: boolean;
  /** Explicit Music goal; absence never classifies old slots or files. */
  audioTarget?: AudioRenditionTarget;
  /**
   * Music only (ledger #279): an optional better-quality cutoff on top of `audioTarget` (minimum
   * bit depth / sample rate for lossless, minimum bitrate for lossy). Absent → tier/codec only.
   */
  upgradeCutoff?: MusicRenditionUpgradeCutoff;
  /** Optional in stored legacy JSON; consumers normalize it to safe backwards-compatible defaults. */
  lifecycle?: RepresentationLifecyclePolicy;
}

export function normalizeRepresentationSlot(slot: RepresentationSlot): RepresentationSlot {
  return { ...slot, lifecycle: normalizeRepresentationLifecycle(slot.lifecycle) };
}

function validateAudioTargets(domain: string, slots: RepresentationSlot[]): void {
  for (const slot of slots) {
    if (
      slot.upgradeCutoff !== undefined &&
      (domain !== "music" ||
        slot.audioTarget === undefined ||
        !musicRenditionUpgradeCutoffSchema.safeParse(slot.upgradeCutoff).success)
    )
      throw new RepresentationAssignmentError(
        "upgrade cutoffs require Music slots with an audio target"
      );
    if (slot.audioTarget === undefined) continue;
    if (
      domain !== "music" ||
      slot.qualityProfileId !== null ||
      !AudioRenditionTargetSchema.safeParse(slot.audioTarget).success
    )
      throw new RepresentationAssignmentError(
        "audio targets require Music slots without a video quality profile"
      );
  }
}

export interface RepresentationProfileView {
  id: string;
  name: string;
  domain: string;
  slots: RepresentationSlot[];
  isDefault: boolean;
  updatedAt: string;
}

function toProfileView(row: RepresentationProfilesTable): RepresentationProfileView {
  return {
    id: row.id,
    name: row.name,
    domain: row.domain,
    slots: (JSON.parse(row.slots) as RepresentationSlot[]).map(normalizeRepresentationSlot),
    isDefault: row.is_default === 1,
    updatedAt: row.updated_at,
  };
}

export class RootFolderRepository {
  constructor(private readonly db: Db) {}

  async create(input: { domain: string; path: string; label: string }): Promise<string> {
    const existing = await this.db
      .selectFrom("root_folders")
      .select("id")
      .where("domain", "=", input.domain)
      .where("path", "=", input.path)
      .executeTakeFirst();
    if (existing) return existing.id;
    const id = randomUUID();
    await this.db
      .insertInto("root_folders")
      .values({
        id,
        domain: input.domain,
        path: input.path,
        label: input.label,
        created_at: nowIso(),
      })
      .execute();
    return id;
  }

  async list(domain?: string): Promise<RootFoldersTable[]> {
    let q = this.db.selectFrom("root_folders").selectAll();
    if (domain) q = q.where("domain", "=", domain);
    return q.orderBy("domain").orderBy("label").execute();
  }

  async get(id: string): Promise<RootFoldersTable | undefined> {
    return this.db.selectFrom("root_folders").selectAll().where("id", "=", id).executeTakeFirst();
  }

  async defaultFor(domain: string): Promise<RootFoldersTable | undefined> {
    return this.db
      .selectFrom("root_folders")
      .selectAll()
      .where("domain", "=", domain)
      .orderBy("created_at")
      .executeTakeFirst();
  }

  async remove(id: string): Promise<void> {
    await withRepresentationWrite(this.db, async (trx) => {
      const profiles = await trx.selectFrom("representation_profiles").select("slots").execute();
      // Invalid configuration cannot authorize removal of a potentially referenced root.
      for (const profile of profiles) {
        let slots: unknown;
        try {
          slots = JSON.parse(profile.slots);
        } catch (error) {
          if (error instanceof SyntaxError)
            throw new RepresentationAssignmentError(
              "invalid representation configuration; repair it before removing roots"
            );
          throw error;
        }
        if (!Array.isArray(slots))
          throw new RepresentationAssignmentError(
            "invalid representation configuration; repair it before removing roots"
          );
        if (slots.some((slot) => slot === null || typeof slot !== "object"))
          throw new RepresentationAssignmentError(
            "invalid representation configuration; repair it before removing roots"
          );
        if (slots.some((slot) => (slot as RepresentationSlot).rootFolderId === id))
          throw new RepresentationAssignmentError(
            "root folder is referenced by a representation setup"
          );
      }
      const movie = await trx
        .selectFrom("movie_representations")
        .select("id")
        .where("root_folder_id", "=", id)
        .executeTakeFirst();
      const episode = await trx
        .selectFrom("episode_representations")
        .select("id")
        .where("root_folder_id", "=", id)
        .executeTakeFirst();
      const music = await trx
        .selectFrom("music_representations")
        .select("id")
        .where("root_folder_id", "=", id)
        .executeTakeFirst();
      const desiredAudio = await trx
        .selectFrom("audiobook_desired_assignments")
        .select("edition_identity_id")
        .where("root_folder_id", "=", id)
        .limit(1)
        .executeTakeFirst();
      if (desiredAudio)
        throw new RepresentationAssignmentError(
          "root folder is referenced by a desired Audiobook assignment",
          409
        );
      const desiredMusic = await trx
        .selectFrom("music_rendition_desired_assignments")
        .select("representation_id")
        .where("root_folder_id", "=", id)
        .limit(1)
        .executeTakeFirst();
      if (desiredMusic)
        throw new RepresentationAssignmentError(
          "root folder is referenced by desired Music settings",
          409
        );
      if (movie || episode || music)
        throw new RepresentationAssignmentError(
          "root folder is referenced by library representations"
        );
      try {
        await trx.deleteFrom("root_folders").where("id", "=", id).execute();
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          (error.code === "23503" || error.code === "SQLITE_CONSTRAINT_FOREIGNKEY")
        )
          throw new RepresentationAssignmentError(
            "root folder gained a reference; refresh before removing it",
            409
          );
        throw error;
      }
    });
  }
}

export class RepresentationProfileRepository {
  constructor(
    private readonly db: Db,
    private readonly captureConfiguration?: (trx: Db) => Promise<() => Promise<unknown>>
  ) {}

  async create(input: {
    name: string;
    domain: string;
    slots: RepresentationSlot[];
    isDefault?: boolean;
  }): Promise<string> {
    return withRepresentationWrite(this.db, async (trx) => {
      const finish = await this.captureConfiguration?.(trx);
      const id = await new RepresentationProfileRepository(trx).#create(input);
      await finish?.();
      return id;
    });
  }

  async #create(
    input: Parameters<RepresentationProfileRepository["create"]>[0],
    identity?: { id: string; created_at: string }
  ): Promise<string> {
    if (input.isDefault)
      await assertVideoRootProfileWritable(this.db, {
        id: "",
        domain: input.domain,
        isDefault: true,
        nextSlots: input.slots,
        becomesDefault: true,
      });
    validateAudioTargets(input.domain, input.slots);
    const duplicate = await this.db
      .selectFrom("representation_profiles")
      .select("id")
      .where("name", "=", input.name)
      .where("domain", "=", input.domain)
      .executeTakeFirst();
    if (duplicate)
      throw new RepresentationAssignmentError(
        "a representation setup with this name already exists in this domain",
        409
      );
    if (input.slots.length === 0)
      throw new RepresentationAssignmentError("a representation profile needs at least one slot");
    const keys = new Set<string>();
    for (const slot of input.slots) {
      if (keys.has(slot.key))
        throw new RepresentationAssignmentError(`duplicate slot key "${slot.key}"`);
      keys.add(slot.key);
    }
    const id = identity?.id ?? randomUUID();
    const now = nowIso();
    await lockQualityProfileReferences(
      this.db,
      input.slots.map((slot) => slot.qualityProfileId)
    );
    if (input.isDefault) await this.#clearDefault(input.domain);
    await this.db
      .insertInto("representation_profiles")
      .values({
        id,
        name: input.name,
        domain: input.domain,
        slots: JSON.stringify(input.slots.map(normalizeRepresentationSlot)),
        is_default: input.isDefault ? 1 : 0,
        created_at: identity?.created_at ?? now,
        updated_at: now,
      })
      .execute();
    return id;
  }

  async #clearDefault(domain: string): Promise<void> {
    const rows = await this.db
      .selectFrom("representation_profiles")
      .select(["id", "updated_at"])
      .where("domain", "=", domain)
      .where("is_default", "=", 1)
      .execute();
    for (const row of rows) {
      await this.db
        .updateTable("representation_profiles")
        .set({ is_default: 0, updated_at: nextRepresentationRevision(row.updated_at) })
        .where("id", "=", row.id)
        .execute();
    }
  }

  async update(
    id: string,
    patch: { slots?: RepresentationSlot[]; name?: string; isDefault?: boolean }
  ): Promise<void> {
    return withRepresentationWrite(this.db, async (trx) => {
      const finish = await this.captureConfiguration?.(trx);
      await new RepresentationProfileRepository(trx).#update(id, patch);
      await finish?.();
    });
  }

  /** Server-owned immutable configuration restore; never an API-supplied create-ID override.
   * Retains native root/audio/default/reference guards in the caller's owning transaction. */
  async restoreConfiguration(row: RepresentationProfilesTable): Promise<void> {
    if (!this.db.isTransaction)
      throw new RepresentationAssignmentError(
        "configuration restore requires its owning transaction"
      );
    await withRepresentationWrite(this.db, async (trx) => {
      const repo = new RepresentationProfileRepository(trx);
      const existing = await trx
        .selectFrom("representation_profiles")
        .selectAll()
        .where("id", "=", row.id)
        .executeTakeFirst();
      const slots = JSON.parse(row.slots) as RepresentationSlot[];
      if (existing) {
        if (existing.domain !== row.domain)
          throw new RepresentationAssignmentError("representation domain changed");
        await repo.#update(row.id, { name: row.name, slots, isDefault: row.is_default === 1 });
      } else
        await repo.#create(
          { name: row.name, domain: row.domain, slots, isDefault: row.is_default === 1 },
          { id: row.id, created_at: row.created_at }
        );
      await validateRepresentationProfileBindings(trx, row.domain, row.id);
      if (!existing)
        await trx
          .updateTable("representation_profiles")
          .set({ updated_at: nextRepresentationRevision(row.updated_at) })
          .where("id", "=", row.id)
          .execute();
    });
  }

  async #update(
    id: string,
    patch: Parameters<RepresentationProfileRepository["update"]>[1]
  ): Promise<void> {
    const row = await this.db
      .selectFrom("representation_profiles")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) throw new RepresentationAssignmentError(`representation profile ${id} not found`);
    await assertVideoRootProfileWritable(this.db, {
      id,
      domain: row.domain,
      isDefault: row.is_default === 1,
      ...(patch.slots
        ? { nextSlots: patch.slots }
        : row.domain === "movie" || row.domain === "series"
          ? { nextSlots: JSON.parse(row.slots) as RepresentationSlot[] }
          : {}),
      ...(patch.isDefault ? { becomesDefault: true } : {}),
    });
    if (patch.name !== undefined) {
      const duplicate = await this.db
        .selectFrom("representation_profiles")
        .select("id")
        .where("name", "=", patch.name)
        .where("domain", "=", row.domain)
        .where("id", "!=", id)
        .executeTakeFirst();
      if (duplicate)
        throw new RepresentationAssignmentError(
          "a representation setup with this name already exists in this domain",
          409
        );
    }
    if (patch.slots !== undefined) {
      validateAudioTargets(row.domain, patch.slots);
      if (patch.slots.length === 0)
        throw new RepresentationAssignmentError("a representation profile needs at least one slot");
      if (new Set(patch.slots.map((slot) => slot.key)).size !== patch.slots.length)
        throw new RepresentationAssignmentError("duplicate slot key");
      await lockQualityProfileReferences(
        this.db,
        patch.slots.map((slot) => slot.qualityProfileId)
      );
    }
    if (patch.isDefault) await this.#clearDefault(row.domain);
    // Clearing the current default also advances its token; advance again from that stored value.
    const current = await this.db
      .selectFrom("representation_profiles")
      .select("updated_at")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    await this.db
      .updateTable("representation_profiles")
      .set({
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.slots !== undefined
          ? { slots: JSON.stringify(patch.slots.map(normalizeRepresentationSlot)) }
          : {}),
        ...(patch.isDefault !== undefined ? { is_default: patch.isDefault ? 1 : 0 } : {}),
        updated_at: nextRepresentationRevision(current.updated_at),
      })
      .where("id", "=", id)
      .execute();
  }

  async list(domain?: string): Promise<RepresentationProfileView[]> {
    let q = this.db.selectFrom("representation_profiles").selectAll();
    if (domain) q = q.where("domain", "=", domain);
    const rows = await q.orderBy("domain").orderBy("name").execute();
    return rows.map(toProfileView);
  }

  async get(id: string): Promise<RepresentationProfileView | undefined> {
    const row = await this.db
      .selectFrom("representation_profiles")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    return row ? toProfileView(row) : undefined;
  }

  async defaultFor(domain: string): Promise<RepresentationProfileView | undefined> {
    const row = await this.db
      .selectFrom("representation_profiles")
      .selectAll()
      .where("domain", "=", domain)
      .where("is_default", "=", 1)
      .executeTakeFirst();
    return row ? toProfileView(row) : undefined;
  }

  /**
   * Resolves the effective profile for a movie/series: explicit item assignment → domain
   * default → null (caller treats null as "single default slot", preserving legacy behavior).
   */
  async resolveForItem(
    domain: string,
    itemProfileId: string | null
  ): Promise<RepresentationProfileView | null> {
    if (itemProfileId) {
      const explicit = await this.get(itemProfileId);
      if (explicit) return explicit;
    }
    return (await this.defaultFor(domain)) ?? null;
  }

  async remove(id: string): Promise<void> {
    await withRepresentationWrite(this.db, async (trx) => {
      const finish = await this.captureConfiguration?.(trx);
      const profile = await trx
        .selectFrom("representation_profiles")
        .select("is_default")
        .where("id", "=", id)
        .executeTakeFirst();
      if (profile?.is_default === 1)
        throw new RepresentationAssignmentError(
          "replace the active default before deleting this representation profile"
        );
      const movie = await trx
        .selectFrom("movies")
        .select("identity_id")
        .where("representation_profile_id", "=", id)
        .executeTakeFirst();
      const series = await trx
        .selectFrom("series")
        .select("identity_id")
        .where("representation_profile_id", "=", id)
        .executeTakeFirst();
      const music = await trx
        .selectFrom("music_representations")
        .select("id")
        .where("profile_id", "=", id)
        .executeTakeFirst();
      const desiredMusic = await trx
        .selectFrom("music_rendition_desired_assignments")
        .select("representation_id")
        .where("profile_id", "=", id)
        .limit(1)
        .executeTakeFirst();
      if (desiredMusic)
        throw new RepresentationAssignmentError(
          "representation profile is referenced by desired Music settings",
          409
        );
      if (movie || series || music)
        throw new RepresentationAssignmentError(
          "representation profile is assigned to library items; change their assignments before deleting"
        );
      try {
        await trx.deleteFrom("representation_profiles").where("id", "=", id).execute();
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          (error.code === "23503" || error.code === "SQLITE_CONSTRAINT_FOREIGNKEY")
        )
          throw new RepresentationAssignmentError(
            "representation profile became referenced; refresh its current assignments",
            409
          );
        throw error;
      }
      await finish?.();
    });
  }
}

// -- realized movie representations ------------------------------------------

export class MovieRepresentationRepository {
  constructor(private readonly db: Db) {}

  async ensureSlot(input: {
    editionId: string;
    slotKey: string;
    qualityProfileId?: string | null;
    rootFolderId?: string | null;
    monitored?: boolean;
  }): Promise<string> {
    if (!this.db.isTransaction)
      return withRepresentationWrite(this.db, (trx) =>
        new MovieRepresentationRepository(trx).ensureSlot(input)
      );
    const existing = await this.db
      .selectFrom("movie_representations")
      .select("id")
      .where("edition_id", "=", input.editionId)
      .where("slot_key", "=", input.slotKey)
      .executeTakeFirst();
    if (existing) return existing.id;
    await lockQualityProfileReferences(this.db, [input.qualityProfileId]);
    const id = randomUUID();
    const now = nowIso();
    await this.db
      .insertInto("movie_representations")
      .values({
        id,
        edition_id: input.editionId,
        slot_key: input.slotKey,
        quality_profile_id: input.qualityProfileId ?? null,
        root_folder_id: input.rootFolderId ?? null,
        monitored: input.monitored === false ? 0 : 1,
        status: "wanted",
        created_at: now,
        updated_at: now,
      })
      .execute();
    return id;
  }

  async attachFile(
    representationId: string,
    fileAssetId: string,
    status: RepresentationStatus = "filled"
  ): Promise<void> {
    await this.db
      .insertInto("movie_representation_files")
      .values({ representation_id: representationId, file_asset_id: fileAssetId })
      .onConflict((oc) => oc.columns(["representation_id", "file_asset_id"]).doNothing())
      .execute();
    await this.db
      .updateTable("movie_representations")
      .set({ status, updated_at: nowIso() })
      .where("id", "=", representationId)
      .execute();
  }

  async slotsForEdition(editionId: string) {
    return this.db
      .selectFrom("movie_representations")
      .selectAll()
      .where("edition_id", "=", editionId)
      .orderBy("slot_key")
      .execute();
  }
}

/**
 * Per-EPISODE representation slots (C3/H6). Mirrors the movie repository: each logical episode owns
 * an independent representation per slot (e.g. HD, UHD) with its own monitored state, quality profile,
 * root folder, status and files — so a UHD acquisition never fulfills or deletes the HD representation
 * and vice-versa. This is the model the Sonarr / Sonarr-4K compat personas resolve against.
 */
export class EpisodeRepresentationRepository {
  constructor(private readonly db: Db) {}

  async ensureSlot(input: {
    episodeIdentityId: string;
    slotKey: string;
    qualityProfileId?: string | null;
    rootFolderId?: string | null;
    monitored?: boolean;
  }): Promise<string> {
    if (!this.db.isTransaction)
      return withRepresentationWrite(this.db, (trx) =>
        new EpisodeRepresentationRepository(trx).ensureSlot(input)
      );
    const existing = await this.db
      .selectFrom("episode_representations")
      .select(["id", "monitored"])
      .where("episode_identity_id", "=", input.episodeIdentityId)
      .where("slot_key", "=", input.slotKey)
      .executeTakeFirst();
    if (existing) {
      // re-activating a slot (a persona monitoring it) flips monitored on without disturbing files
      if (input.monitored === true && existing.monitored !== 1) {
        await this.db
          .updateTable("episode_representations")
          .set({ monitored: 1, updated_at: nowIso() })
          .where("id", "=", existing.id)
          .execute();
      }
      return existing.id;
    }
    await lockQualityProfileReferences(this.db, [input.qualityProfileId]);
    const id = randomUUID();
    const now = nowIso();
    await this.db
      .insertInto("episode_representations")
      .values({
        id,
        episode_identity_id: input.episodeIdentityId,
        slot_key: input.slotKey,
        quality_profile_id: input.qualityProfileId ?? null,
        root_folder_id: input.rootFolderId ?? null,
        monitored: input.monitored === false ? 0 : 1,
        status: "wanted",
        created_at: now,
        updated_at: now,
      })
      .execute();
    return id;
  }

  async attachFile(
    representationId: string,
    fileAssetId: string,
    status: RepresentationStatus = "filled"
  ): Promise<void> {
    await this.db
      .insertInto("episode_representation_files")
      .values({ representation_id: representationId, file_asset_id: fileAssetId })
      .onConflict((oc) => oc.columns(["representation_id", "file_asset_id"]).doNothing())
      .execute();
    await this.db
      .updateTable("episode_representations")
      .set({ status, updated_at: nowIso() })
      .where("id", "=", representationId)
      .execute();
  }

  async slotsForEpisode(episodeIdentityId: string) {
    return this.db
      .selectFrom("episode_representations")
      .selectAll()
      .where("episode_identity_id", "=", episodeIdentityId)
      .orderBy("slot_key")
      .execute();
  }

  /** live (present) files for a representation slot */
  async liveFiles(representationId: string) {
    return this.db
      .selectFrom("episode_representation_files")
      .innerJoin("file_assets", "file_assets.id", "episode_representation_files.file_asset_id")
      .select(["file_assets.id", "file_assets.path"])
      .where("episode_representation_files.representation_id", "=", representationId)
      .where("file_assets.missing_since", "is", null)
      .execute();
  }
}
