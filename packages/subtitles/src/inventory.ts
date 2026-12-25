import { evaluateSubtitleCoverage } from "./coverage.js";
import { TAG_PROFILE_SETTING, parseTagProfileSetting, subtitleTagMatch } from "./tag-profile.js";
import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Db, SubtitleArtifactsTable } from "@mediarr/database";
import {
  nowIso,
  resolveSubtitleProfileId,
  subtitleAssignmentRef,
  type SubtitleDefaultDomain,
} from "@mediarr/database";
import {
  classifySidecar,
  isBitmapSubtitleCodec,
  sidecarOwner,
  type TechnicalMediaInfo,
} from "@mediarr/storage";
import { type LanguageProfile, type SubtitleRequirement } from "./languages.js";
import {
  FOREIGN_AUDIO_SETTING,
  foreignAudioOnly,
  recordedAudioLanguages,
} from "./foreign-audio.js";

/** Video siblings that can own a subtitle sidecar in the same directory (S21). */
const SIBLING_MEDIA_EXTENSIONS = new Set([
  ".mkv",
  ".mp4",
  ".avi",
  ".mov",
  ".wmv",
  ".m4v",
  ".ts",
  ".m2ts",
  ".webm",
  ".mpg",
  ".mpeg",
]);

export interface EffectiveSubtitleProfile {
  enabled: boolean;
  profile: LanguageProfile;
  /** A configured profile cannot safely be resolved. Never substitute another language. */
  invalidDefault?: true;
}

export interface WantedEntry {
  mediaFileAssetId: string;
  mediaPath: string;
  requirement: SubtitleRequirement;
  reason: string;
  /** existing best score for upgrade decisions; null = nothing satisfies yet */
  existingScore: number | null;
  /** Effective per-file profile language matching, carried into provider search. */
  equivalences: Record<string, string[]>;
}

interface StoredRepresentationSlot {
  key: string;
  clientTag?: string | null;
  lifecycle?: {
    subtitlesEnabled?: boolean;
    subtitleProfileId?: string | null;
  } | null;
}

/**
 * Subtitle inventory: embedded streams (from Media Truth analysis) + external sidecar files,
 * unified as lineage-bearing artifacts. Wanted computation explains WHY each entry is wanted.
 */
export class SubtitleInventory {
  constructor(private readonly db: Db) {}

  /** Syncs embedded-subtitle artifacts for a media file from its analyzed media_info. */
  async syncEmbedded(mediaFileAssetId: string): Promise<number> {
    const asset = await this.db
      .selectFrom("file_assets")
      .selectAll()
      .where("id", "=", mediaFileAssetId)
      .executeTakeFirstOrThrow();
    if (!asset.media_info) return 0;
    const info = JSON.parse(asset.media_info) as TechnicalMediaInfo;
    let created = 0;
    for (const [index, stream] of info.subtitles.entries()) {
      const streamFormat = stream.codec
        ? isBitmapSubtitleCodec(stream.codec)
          ? "bitmap"
          : "text"
        : null;
      const existing = await this.db
        .selectFrom("subtitle_artifacts")
        .select(["id", "format"])
        .where("media_file_asset_id", "=", mediaFileAssetId)
        .where("kind", "=", "embedded")
        .where("stream_index", "=", index)
        .executeTakeFirst();
      if (existing) {
        // older analyses recorded no codec: fill the stream kind in once it is known
        if (existing.format === null && streamFormat)
          await this.db
            .updateTable("subtitle_artifacts")
            .set({ format: streamFormat })
            .where("id", "=", existing.id)
            .execute();
        continue;
      }
      await this.db
        .insertInto("subtitle_artifacts")
        .values({
          id: randomUUID(),
          media_file_asset_id: mediaFileAssetId,
          language: (stream.language ?? "und").toLowerCase(),
          forced: stream.forced ? 1 : 0,
          hearing_impaired: stream.hearingImpaired ? 1 : 0,
          kind: "embedded",
          origin: "original",
          parent_artifact_id: null,
          path: null,
          stream_index: index,
          provider: null,
          score: null,
          // embedded streams record their kind: "bitmap" (PGS/VobSub, not extractable as text) or "text"
          format: streamFormat,
          superseded_at: null,
          created_at: nowIso(),
        })
        .execute();
      created++;
    }
    return created;
  }

  /** Discovers external sidecar subtitles next to a media file. */
  async discoverExternal(mediaFileAssetId: string, mediaPath: string): Promise<number> {
    const dir = path.dirname(mediaPath);
    let entries: string[] = [];
    try {
      entries = await fsp.readdir(dir);
    } catch {
      return 0;
    }
    // Only a successful directory inventory can prove that a recorded sidecar disappeared.
    const active = await this.db
      .selectFrom("subtitle_artifacts")
      .select(["id", "path"])
      .where("media_file_asset_id", "=", mediaFileAssetId)
      .where("kind", "=", "external")
      .where("superseded_at", "is", null)
      .limit(1001)
      .execute();
    const names = new Set(entries);
    if (active.length <= 1000) {
      const absent = active
        .filter(
          (row) => row.path && path.dirname(row.path) === dir && !names.has(path.basename(row.path))
        )
        .map((row) => row.id);
      if (absent.length)
        await this.db
          .updateTable("subtitle_artifacts")
          .set({ superseded_at: nowIso() })
          .where("id", "in", absent)
          .where("superseded_at", "is", null)
          .execute();
    }
    let created = 0;
    // S21 — a sidecar belongs to the media file whose stem it continues at a boundary, and to the
    // LONGEST such stem in the directory ("Show.S01E01.en.srt" is not "Show.S01E0.mkv"'s).
    const mediaFiles = entries
      .filter(
        (entry) =>
          entry !== path.basename(mediaPath) &&
          SIBLING_MEDIA_EXTENSIONS.has(path.extname(entry).toLowerCase())
      )
      .map((entry) => ({ sourcePath: path.join(dir, entry) }));
    const self = { sourcePath: mediaPath };
    for (const entry of entries) {
      if (sidecarOwner(entry, [self, ...mediaFiles]) !== self) continue;
      const classification = classifySidecar(entry);
      if (classification.kind !== "subtitle") continue;
      const fullPath = path.join(dir, entry);
      const existing = await this.db
        .selectFrom("subtitle_artifacts")
        .select("id")
        .where("path", "=", fullPath)
        .where("superseded_at", "is", null)
        .executeTakeFirst();
      if (existing) continue;
      await this.db
        .insertInto("subtitle_artifacts")
        .values({
          id: randomUUID(),
          media_file_asset_id: mediaFileAssetId,
          language: classification.language ?? "und",
          forced: classification.forced ? 1 : 0,
          hearing_impaired: classification.hearingImpaired ? 1 : 0,
          kind: "external",
          origin: "original",
          parent_artifact_id: null,
          path: fullPath,
          stream_index: null,
          provider: null,
          score: null,
          format: path.extname(entry).slice(1),
          superseded_at: null,
          created_at: nowIso(),
        })
        .execute();
      created++;
    }
    return created;
  }

  async artifactsFor(mediaFileAssetId: string): Promise<SubtitleArtifactsTable[]> {
    return this.db
      .selectFrom("subtitle_artifacts")
      .selectAll()
      .where("media_file_asset_id", "=", mediaFileAssetId)
      .where("superseded_at", "is", null)
      .execute();
  }

  /**
   * R3 representation policy lookup. File ownership is durable through the realized representation
   * mappings. We resolve the CURRENT profile for that item/series and then the canonical slot key.
   * ST072: the profile follows the order per-item assignment (the series' for an episode) → slot →
   * title tag → foreign audio → domain default → the caller's fallback (the first language
   * profile). A slot with subtitles switched off stays off: the assignment only picks the profile.
   * A slot profile or assignment that no longer exists continues down that order rather than
   * silently disabling all subtitles. A domain default that is
   * unreadable or points at a deleted profile is NOT replaced: the file reports `invalidDefault`
   * and gets no wanted entries until the operator repairs the default. Unmapped files keep the
   * caller's fallback.
   */
  async effectiveProfile(
    mediaFileAssetId: string,
    fallback: LanguageProfile
  ): Promise<EffectiveSubtitleProfile> {
    const movie = await this.db
      .selectFrom("movie_representation_files")
      .innerJoin(
        "movie_representations",
        "movie_representations.id",
        "movie_representation_files.representation_id"
      )
      .innerJoin("movie_editions", "movie_editions.id", "movie_representations.edition_id")
      .innerJoin("movies", "movies.identity_id", "movie_editions.movie_identity_id")
      .select([
        "movie_representations.slot_key as slot_key",
        "movies.representation_profile_id as profile_id",
        "movies.identity_id as item_id",
      ])
      .where("movie_representation_files.file_asset_id", "=", mediaFileAssetId)
      .executeTakeFirst();

    let domain: SubtitleDefaultDomain;
    let slotKey: string;
    let assignedProfileId: string | null;
    let resourceRef: string;
    if (movie) {
      domain = "movie";
      slotKey = movie.slot_key;
      assignedProfileId = movie.profile_id;
      resourceRef = subtitleAssignmentRef("movie", movie.item_id);
    } else {
      const episode = await this.db
        .selectFrom("episode_representation_files")
        .innerJoin(
          "episode_representations",
          "episode_representations.id",
          "episode_representation_files.representation_id"
        )
        .innerJoin(
          "episodes",
          "episodes.identity_id",
          "episode_representations.episode_identity_id"
        )
        .innerJoin("series", "series.identity_id", "episodes.series_identity_id")
        .select([
          "episode_representations.slot_key as slot_key",
          "series.representation_profile_id as profile_id",
          "series.identity_id as item_id",
        ])
        .where("episode_representation_files.file_asset_id", "=", mediaFileAssetId)
        .executeTakeFirst();
      if (!episode) {
        const legacy = await this.#legacyOwner(mediaFileAssetId);
        return this.#withDefault(
          legacy?.domain ?? null,
          null,
          fallback,
          mediaFileAssetId,
          legacy?.resourceRef
        );
      }
      domain = "series";
      slotKey = episode.slot_key;
      assignedProfileId = episode.profile_id;
      resourceRef = subtitleAssignmentRef("series", episode.item_id);
    }

    const profileRow = assignedProfileId
      ? await this.db
          .selectFrom("representation_profiles")
          .select("slots")
          .where("id", "=", assignedProfileId)
          .executeTakeFirst()
      : await this.db
          .selectFrom("representation_profiles")
          .select("slots")
          .where("domain", "=", domain)
          .where("is_default", "=", 1)
          .executeTakeFirst();
    if (!profileRow)
      return this.#withDefault(domain, null, fallback, mediaFileAssetId, resourceRef);

    let slots: StoredRepresentationSlot[] = [];
    try {
      slots = JSON.parse(profileRow.slots) as StoredRepresentationSlot[];
    } catch {
      return this.#withDefault(domain, null, fallback, mediaFileAssetId, resourceRef);
    }
    const lifecycle = slots.find((slot) => slot.key === slotKey)?.lifecycle;
    if (lifecycle?.subtitlesEnabled === false) return { enabled: false, profile: fallback };
    return this.#withDefault(
      domain,
      lifecycle?.subtitleProfileId ?? null,
      fallback,
      mediaFileAssetId,
      resourceRef
    );
  }

  /**
   * Legacy (pre-representation) mappings still prove the domain, so the domain default applies,
   * and the owning movie or series, so its per-item assignment applies. A file mapped to both a
   * movie and an episode keeps the movie domain but no owner: no assignment is guessed.
   */
  async #legacyOwner(
    mediaFileAssetId: string
  ): Promise<{ domain: SubtitleDefaultDomain; resourceRef?: string } | null> {
    const movie = await this.db
      .selectFrom("movie_edition_files")
      .leftJoin("movie_editions", "movie_editions.id", "movie_edition_files.edition_id")
      .select("movie_editions.movie_identity_id as item_id")
      .where("movie_edition_files.file_asset_id", "=", mediaFileAssetId)
      .executeTakeFirst();
    const episode = await this.db
      .selectFrom("episode_file_mappings")
      .leftJoin("episodes", "episodes.identity_id", "episode_file_mappings.episode_identity_id")
      .select("episodes.series_identity_id as item_id")
      .where("episode_file_mappings.file_asset_id", "=", mediaFileAssetId)
      .executeTakeFirst();
    if (movie && episode) return { domain: "movie" };
    if (movie)
      return {
        domain: "movie",
        ...(movie.item_id ? { resourceRef: subtitleAssignmentRef("movie", movie.item_id) } : {}),
      };
    if (episode)
      return {
        domain: "series",
        ...(episode.item_id ? { resourceRef: subtitleAssignmentRef("series", episode.item_id) } : {}),
      };
    return null;
  }

  /** Applies the shared ST072 order below the slot policy; the caller's fallback is the first profile. */
  async #withDefault(
    domain: SubtitleDefaultDomain | null,
    slotProfileId: string | null,
    fallback: LanguageProfile,
    mediaFileAssetId?: string,
    resourceRef?: string
  ): Promise<EffectiveSubtitleProfile> {
    let resolution = await resolveSubtitleProfileId(this.db, {
      domain,
      slotProfileId,
      resourceRef: resourceRef ?? null,
    });
    if (resolution.source === "item") {
      const item = await this.#loadProfile(resolution.profileId);
      if (item) return { enabled: true, profile: item };
      resolution = await resolveSubtitleProfileId(this.db, { domain, slotProfileId });
    }
    if (resolution.source === "slot") {
      const slot = await this.#loadProfile(resolution.profileId);
      if (slot) return { enabled: true, profile: slot };
      resolution = await resolveSubtitleProfileId(this.db, { domain, slotProfileId: null });
    }
    if (mediaFileAssetId && domain) {
      const settings = await this.db
        .selectFrom("app_settings")
        .select(["key", "value"])
        .where("key", "in", [TAG_PROFILE_SETTING, FOREIGN_AUDIO_SETTING])
        .execute();
      const tag = settings.find((row) => row.key === TAG_PROFILE_SETTING);
      if (tag) {
        const rule = parseTagProfileSetting(tag.value);
        const match = rule ? await subtitleTagMatch(this.db, mediaFileAssetId, rule.tagId) : "unsafe";
        if (match !== "none") {
          const profile = rule && match === "match" ? await this.#loadProfile(rule.profileId) : null;
          return profile
            ? { enabled: true, profile }
            : { enabled: false, profile: fallback, invalidDefault: true };
        }
      }
      // FE021: only files whose recorded audio is entirely outside Dutch/English.
      const foreignId = settings.find((row) => row.key === FOREIGN_AUDIO_SETTING)?.value;
      if (foreignId) {
        const foreign = await this.#foreignAudioProfile(mediaFileAssetId, foreignId);
        if (foreign) return { enabled: true, profile: foreign };
      }
    }
    if (resolution.source === "domain-invalid")
      return { enabled: false, profile: fallback, invalidDefault: true };
    if (resolution.source === "domain") {
      const configured = await this.#loadProfile(resolution.profileId);
      return configured
        ? { enabled: true, profile: configured }
        : { enabled: false, profile: fallback, invalidDefault: true };
    }
    return { enabled: true, profile: fallback };
  }

  async #foreignAudioProfile(mediaFileAssetId: string, profileId: string): Promise<LanguageProfile | null> {
    const asset = await this.db
      .selectFrom("file_assets")
      .select("media_info")
      .where("id", "=", mediaFileAssetId)
      .executeTakeFirst();
    const languages = recordedAudioLanguages(asset?.media_info);
    if (!languages || !foreignAudioOnly(languages)) return null;
    // a deleted profile disables the rule (the normal order applies), never a guess
    return this.#loadProfile(profileId);
  }

  async #loadProfile(id: string): Promise<LanguageProfile | null> {
    const row = await this.db
      .selectFrom("language_profiles")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) return null;
    try {
      return {
        id: row.id,
        name: row.name,
        requirements: JSON.parse(row.requirements),
        audioExclusions: JSON.parse(row.audio_exclusions),
        equivalences: JSON.parse(row.equivalences),
      } as LanguageProfile;
    } catch {
      return null;
    }
  }

  /** Computes wanted subtitles for a media file against its representation policy (or fallback profile). */
  async wanted(
    mediaFileAssetId: string,
    mediaPath: string,
    profile: LanguageProfile,
    audioLanguages: string[],
    profileSelection: "representation" | "manual" = "representation"
  ): Promise<WantedEntry[]> {
    const effective = await this.effectiveProfile(mediaFileAssetId, profile);
    if (!effective.enabled) return [];
    // Explicit manual evaluation selects criteria, never enables a disabled representation slot.
    if (profileSelection !== "manual") profile = effective.profile;
    const artifacts = await this.artifactsFor(mediaFileAssetId);
    const entries: WantedEntry[] = [];
    for (const coverage of evaluateSubtitleCoverage(profile, audioLanguages, artifacts)) {
      const { requirement, existingScore } = coverage;
      if (coverage.state === "audio_excluded" || coverage.state === "present") continue;
      entries.push({
        mediaFileAssetId,
        mediaPath,
        requirement,
        reason:
          coverage.state === "missing"
            ? `no ${requirement.language} subtitle (forced: ${requirement.forced}, HI: ${requirement.hearingImpaired})`
            : `best score ${existingScore} below cutoff ${requirement.cutoffScore} (upgrade)`,
        existingScore,
        equivalences: profile.equivalences,
      });
    }
    return entries;
  }
}
