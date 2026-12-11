import { randomUUID } from "node:crypto";
import type { Db, CreatorContentKind } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { IdentityRepository } from "@mediarr/domain";
import type { ContentKind } from "./extractor.js";
import { resolveEffectivePolicy, type CreatorSourcePolicy, type EffectivePolicy, type MediaLike, type SourceMembershipPolicy } from "./policy.js";

/**
 * Creator/media repository on the identity graph. Creators are keyed by the stable provider channel
 * id; media by (provider, provider media id) — so the SAME video discovered through a channel and
 * multiple playlists resolves to ONE canonical identity (never downloaded twice). Memberships record
 * provenance; the effective policy is resolved deterministically across them.
 */

export interface UpsertMediaInput {
  providerMediaId: string;
  provider?: string;
  creatorIdentityId?: string | null;
  title: string;
  url: string;
  contentKind: ContentKind;
  liveStatus?: string | null;
  publishedAt?: string | null;
  durationSeconds?: number | null;
  description?: string | null;
  language?: string | null;
}

export class CreatorRepository {
  readonly #identities: IdentityRepository;
  constructor(private readonly db: Db) {
    this.#identities = new IdentityRepository(db);
  }

  async findOrCreateCreator(input: { provider?: string; providerChannelId: string; name: string; handle?: string | null; imageUrl?: string | null; description?: string | null; representationProfileId?: string | null }): Promise<string> {
    const provider = input.provider ?? "youtube";
    const existing = await this.db.selectFrom("creators").select(["identity_id"]).where("provider", "=", provider).where("provider_channel_id", "=", input.providerChannelId).executeTakeFirst();
    if (existing) return existing.identity_id;
    const identityId = await this.#identities.create("creator");
    const now = nowIso();
    await this.db
      .insertInto("creators")
      .values({ identity_id: identityId, provider, provider_channel_id: input.providerChannelId, name: input.name, handle: input.handle ?? null, description: input.description ?? null, image_url: input.imageUrl ?? null, monitored: 1, root_folder: null, representation_profile_id: input.representationProfileId ?? null, created_at: now, updated_at: now })
      .execute();
    // provider ids as aliases/evidence (channel id + handle) — name is never the identity
    await this.#identities.setExternalAlias(identityId, { provider, namespace: "youtube.channel", value: input.providerChannelId });
    if (input.handle) await this.#identities.setExternalAlias(identityId, { provider, namespace: "youtube.handle", value: input.handle });
    return identityId;
  }

  async getCreator(identityId: string) {
    return this.db.selectFrom("creators").selectAll().where("identity_id", "=", identityId).executeTakeFirst();
  }

  /** Idempotent by (provider, provider media id) — the dedupe anchor. */
  async upsertMedia(input: UpsertMediaInput): Promise<{ id: string; created: boolean }> {
    const provider = input.provider ?? "youtube";
    const existing = await this.db.selectFrom("creator_media").select(["identity_id"]).where("provider", "=", provider).where("provider_media_id", "=", input.providerMediaId).executeTakeFirst();
    const now = nowIso();
    if (existing) {
      await this.db
        .updateTable("creator_media")
        .set({ title: input.title, url: input.url, content_kind: input.contentKind as CreatorContentKind, live_status: input.liveStatus ?? null, ...(input.publishedAt ? { published_at: input.publishedAt } : {}), ...(input.durationSeconds != null ? { duration_seconds: input.durationSeconds } : {}), ...(input.creatorIdentityId ? { creator_identity_id: input.creatorIdentityId } : {}), updated_at: now })
        .where("identity_id", "=", existing.identity_id)
        .execute();
      return { id: existing.identity_id, created: false };
    }
    const identityId = await this.#identities.create("creator-media");
    await this.db
      .insertInto("creator_media")
      .values({ identity_id: identityId, creator_identity_id: input.creatorIdentityId ?? null, provider, provider_media_id: input.providerMediaId, title: input.title, url: input.url, content_kind: input.contentKind as CreatorContentKind, live_status: input.liveStatus ?? null, published_at: input.publishedAt ?? null, duration_seconds: input.durationSeconds ?? null, description: input.description ?? null, language: input.language ?? null, monitored: 1, wanted: 0, file_asset_id: null, created_at: now, updated_at: now })
      .execute();
    await this.#identities.setExternalAlias(identityId, { provider, namespace: "youtube.video", value: input.providerMediaId });
    return { id: identityId, created: true };
  }

  async getMedia(identityId: string) {
    return this.db.selectFrom("creator_media").selectAll().where("identity_id", "=", identityId).executeTakeFirst();
  }

  /** Records a source membership (idempotent); membership is provenance, not a copy of the media. */
  async addMembership(mediaIdentityId: string, sourceId: string, sourceKind: string, position?: number | null): Promise<void> {
    const now = nowIso();
    const existing = await this.db.selectFrom("creator_source_memberships").select(["media_identity_id"]).where("media_identity_id", "=", mediaIdentityId).where("source_id", "=", sourceId).executeTakeFirst();
    if (existing) {
      await this.db.updateTable("creator_source_memberships").set({ removed_at: null, ...(position != null ? { position } : {}) }).where("media_identity_id", "=", mediaIdentityId).where("source_id", "=", sourceId).execute();
      return;
    }
    await this.db.insertInto("creator_source_memberships").values({ media_identity_id: mediaIdentityId, source_id: sourceId, source_kind: sourceKind, position: position ?? null, observed_at: now, removed_at: null }).execute();
  }

  async listMemberships(mediaIdentityId: string) {
    return this.db.selectFrom("creator_source_memberships").selectAll().where("media_identity_id", "=", mediaIdentityId).execute();
  }

  /** Membership disappearance is EVIDENCE — mark removed, never delete the downloaded media. */
  async markMembershipRemoved(mediaIdentityId: string, sourceId: string): Promise<void> {
    await this.db.updateTable("creator_source_memberships").set({ removed_at: nowIso() }).where("media_identity_id", "=", mediaIdentityId).where("source_id", "=", sourceId).execute();
  }

  /** Deterministic effective policy for a media item, across all its (non-removed) source memberships. */
  async effectivePolicy(mediaIdentityId: string): Promise<EffectivePolicy> {
    const media = await this.getMedia(mediaIdentityId);
    if (!media) return { action: "ignore", decidedBySourceId: null, explanation: [] };
    const memberships = await this.db.selectFrom("creator_source_memberships").selectAll().where("media_identity_id", "=", mediaIdentityId).where("removed_at", "is", null).execute();
    const withPolicy: SourceMembershipPolicy[] = [];
    for (const m of memberships) {
      const src = await this.db.selectFrom("monitorable_sources").select(["policy", "label", "kind"]).where("id", "=", m.source_id).executeTakeFirst();
      const policy = (src?.policy ? (JSON.parse(src.policy) as CreatorSourcePolicy) : { futureMode: "discover", initialHistory: { kind: "future-only" } }) as CreatorSourcePolicy;
      withPolicy.push({ sourceId: m.source_id, sourceKind: m.source_kind, ...(src?.label ? { label: src.label } : {}), policy });
    }
    const mediaLike: MediaLike = { title: media.title, description: media.description, durationSeconds: media.duration_seconds, publishedAt: media.published_at, contentKind: media.content_kind, language: media.language, liveStatus: media.live_status };
    return resolveEffectivePolicy(mediaLike, withPolicy);
  }

  async linkMediaFile(mediaIdentityId: string, fileAssetId: string): Promise<void> {
    await this.db.updateTable("creator_media").set({ file_asset_id: fileAssetId, wanted: 0, updated_at: nowIso() }).where("identity_id", "=", mediaIdentityId).execute();
  }

  async setWanted(mediaIdentityId: string, wanted: boolean): Promise<void> {
    await this.db.updateTable("creator_media").set({ wanted: wanted ? 1 : 0, updated_at: nowIso() }).where("identity_id", "=", mediaIdentityId).execute();
  }

  // -- failures --------------------------------------------------------------

  async recordFailure(mediaIdentityId: string, input: { kind: string; permanent: boolean; error: string; nextRetryAt?: string | null }): Promise<void> {
    const now = nowIso();
    const existing = await this.db.selectFrom("creator_media_failures").selectAll().where("media_identity_id", "=", mediaIdentityId).executeTakeFirst();
    if (existing) {
      await this.db.updateTable("creator_media_failures").set({ kind: input.kind, permanent: input.permanent ? 1 : 0, attempts: existing.attempts + 1, last_error: input.error.slice(0, 500), next_retry_at: input.nextRetryAt ?? null, updated_at: now }).where("media_identity_id", "=", mediaIdentityId).execute();
    } else {
      await this.db.insertInto("creator_media_failures").values({ media_identity_id: mediaIdentityId, kind: input.kind, permanent: input.permanent ? 1 : 0, attempts: 1, last_error: input.error.slice(0, 500), next_retry_at: input.nextRetryAt ?? null, updated_at: now }).execute();
    }
  }

  async getFailure(mediaIdentityId: string) {
    return this.db.selectFrom("creator_media_failures").selectAll().where("media_identity_id", "=", mediaIdentityId).executeTakeFirst();
  }

  async clearFailure(mediaIdentityId: string): Promise<void> {
    await this.db.deleteFrom("creator_media_failures").where("media_identity_id", "=", mediaIdentityId).execute();
  }

  // -- snapshots -------------------------------------------------------------

  async recordSnapshot(input: {
    mediaIdentityId: string;
    providerMediaId: string;
    channelId: string | null;
    playlistIds: string[];
    title: string;
    publishedAt: string | null;
    extractorVersion: string | null;
    formatCandidates: unknown[];
    selectedFormat: string | null;
    subtitles: string[];
    assets: unknown[];
    sourceUrl: string;
    policyVersion: string | null;
    effectivePolicy: EffectivePolicy;
  }): Promise<string> {
    const id = randomUUID();
    await this.db
      .insertInto("creator_extraction_snapshots")
      .values({ id, media_identity_id: input.mediaIdentityId, provider_media_id: input.providerMediaId, channel_id: input.channelId, playlist_ids: JSON.stringify(input.playlistIds), title: input.title, published_at: input.publishedAt, extractor_version: input.extractorVersion, format_candidates: JSON.stringify(input.formatCandidates), selected_format: input.selectedFormat, subtitles: JSON.stringify(input.subtitles), assets: JSON.stringify(input.assets), source_url: input.sourceUrl, policy_version: input.policyVersion, effective_policy: JSON.stringify(input.effectivePolicy), captured_at: nowIso() })
      .execute();
    return id;
  }

  async listSnapshots(mediaIdentityId: string) {
    return this.db.selectFrom("creator_extraction_snapshots").selectAll().where("media_identity_id", "=", mediaIdentityId).orderBy("captured_at", "desc").execute();
  }
}
