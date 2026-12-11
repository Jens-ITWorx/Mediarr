import { createHash, randomUUID } from "node:crypto";
import {
  hasConsistentReadIsolation,
  isPostgresDb,
  lockQualityProfileReferences,
  nowIso,
  type Db,
  type ReleaseRestrictionsTable,
} from "@mediarr/database";
import {
  RELEASE_RESTRICTION_LIMIT,
  AppError,
  ErrorCode,
  releaseRestrictionScopeSchema,
  type ReleaseRestrictionContext,
  type ReleaseRestrictionDto,
  type ReleaseRestrictionScope,
  type ReleaseRestrictionSpec,
} from "@mediarr/contracts";
import {
  validateReleaseRestrictionSpec,
  type ReleaseRestrictionSnapshot,
} from "./release-restrictions.js";
import type { DecisionTarget } from "./decision.js";

function fields(spec: ReleaseRestrictionSpec) {
  return {
    name: spec.name,
    enabled: spec.enabled ? 1 : 0,
    mode: spec.mode,
    scope_type: spec.scope.type,
    scope_id: spec.scope.id,
    alternatives: JSON.stringify(spec.alternatives),
    preference_score: spec.preferenceScore,
  };
}

function decode(row: ReleaseRestrictionsTable): {
  dto: ReleaseRestrictionDto;
  snapshot: ReleaseRestrictionSnapshot;
} {
  const name =
    typeof row.name === "string"
      ? row.name.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 120)
      : "Unnamed restriction";
  const scope = releaseRestrictionScopeSchema.safeParse({ type: row.scope_type, id: row.scope_id });
  const digest = createHash("sha256").update(JSON.stringify(row)).digest("hex");
  let spec: ReleaseRestrictionSpec | null = null;
  let invalidReason: string | undefined;
  let alternatives: unknown = null;
  try {
    if (row.alternatives.length > 64 * 1024)
      throw new Error("stored alternatives exceed the configuration limit");
    try {
      alternatives = JSON.parse(row.alternatives);
    } catch {
      throw new Error("invalid stored alternatives JSON");
    }
    if (!Number.isInteger(row.version) || row.version < 1)
      throw new Error("invalid stored revision");
    spec = validateReleaseRestrictionSpec({
      name: row.name,
      enabled: row.enabled === 0 ? false : row.enabled === 1 ? true : null,
      mode: row.mode,
      scope: { type: row.scope_type, id: row.scope_id },
      alternatives,
      preferenceScore: row.preference_score,
    });
  } catch (error) {
    invalidReason =
      error instanceof Error ? error.message : "stored configuration cannot be evaluated";
  }
  return {
    dto: {
      id: row.id,
      name,
      enabled: row.enabled !== 0,
      version: row.version,
      spec,
      scope: scope.success ? scope.data : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(invalidReason ? { invalidReason } : {}),
    },
    snapshot: {
      id: row.id,
      name,
      version: Number.isInteger(row.version) ? row.version : null,
      configurationDigest: digest,
      spec,
      ...(invalidReason ? { invalidReason } : {}),
    },
  };
}

/** CAS is the write fence; callers compose configuration effects/audit in their own DB transaction. */
export async function withReleaseRestrictionWrite<T>(
  db: Db,
  edit: (trx: Db) => Promise<T>
): Promise<T> {
  const locked = async (trx: Db) => {
    const key = "release.restrictions.write-lock";
    await trx
      .insertInto("app_settings")
      .values({ key, value: "initial", updated_at: nowIso() })
      .onConflict((oc) => oc.column("key").doNothing())
      .execute();
    // A portable writer lock, acquired before count/binding reads. PostgreSQL holds the row
    // lock until commit; SQLite serializes the writer. API and migration use this same fence.
    await trx
      .updateTable("app_settings")
      .set({ value: randomUUID(), updated_at: nowIso() })
      .where("key", "=", key)
      .execute();
    return edit(trx);
  };
  return db.isTransaction ? locked(db) : db.transaction().execute(locked);
}

export class ReleaseRestrictionRepository {
  constructor(private readonly db: Db) {}

  async list(limit = RELEASE_RESTRICTION_LIMIT, offset = 0): Promise<ReleaseRestrictionDto[]> {
    return (
      await this.db
        .selectFrom("release_restrictions")
        .selectAll()
        .orderBy("name")
        .orderBy("id")
        .limit(Math.max(1, Math.min(RELEASE_RESTRICTION_LIMIT, limit)))
        .offset(Math.max(0, offset))
        .execute()
    ).map((row) => decode(row).dto);
  }
  async get(id: string): Promise<ReleaseRestrictionDto | null> {
    const row = await this.db
      .selectFrom("release_restrictions")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    return row ? decode(row).dto : null;
  }
  async create(
    value: ReleaseRestrictionSpec,
    provenance?: { source: string; sourceId: string; planId?: string }
  ): Promise<ReleaseRestrictionDto> {
    const spec = validateReleaseRestrictionSpec(value);
    if (!this.db.isTransaction)
      return withReleaseRestrictionWrite(this.db, (trx) =>
        new ReleaseRestrictionRepository(trx).create(spec, provenance)
      );
    if (spec.scope.type === "profile") await lockQualityProfileReferences(this.db, [spec.scope.id]);
    const count = await this.db
      .selectFrom("release_restrictions")
      .select(({ fn }) => fn.countAll<number>().as("count"))
      .executeTakeFirstOrThrow();
    if (Number(count.count) >= RELEASE_RESTRICTION_LIMIT)
      throw new AppError(
        ErrorCode.CONFLICT,
        "Maximum 256 configured restrictions; remove a rule before creating another",
        409
      );
    const row = await this.db
      .insertInto("release_restrictions")
      .values({
        id: randomUUID(),
        ...fields(spec),
        version: 1,
        provenance: provenance ? JSON.stringify(provenance) : null,
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return decode(row).dto;
  }
  async update(
    id: string,
    expectedVersion: number,
    value: ReleaseRestrictionSpec
  ): Promise<ReleaseRestrictionDto | null> {
    const spec = validateReleaseRestrictionSpec(value);
    if (
      !Number.isSafeInteger(expectedVersion) ||
      expectedVersion < 1 ||
      expectedVersion >= 2_147_483_647
    )
      return null;
    if (!this.db.isTransaction)
      return withReleaseRestrictionWrite(this.db, (trx) =>
        new ReleaseRestrictionRepository(trx).update(id, expectedVersion, spec)
      );
    if (spec.scope.type === "profile") await lockQualityProfileReferences(this.db, [spec.scope.id]);
    const row = await this.db
      .updateTable("release_restrictions")
      .set({ ...fields(spec), version: expectedVersion + 1, updated_at: nowIso() })
      .where("id", "=", id)
      .where("version", "=", expectedVersion)
      .returningAll()
      .executeTakeFirst();
    return row ? decode(row).dto : null;
  }
  async remove(id: string, expectedVersion: number): Promise<boolean> {
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) return false;
    const result = await this.db
      .deleteFrom("release_restrictions")
      .where("id", "=", id)
      .where("version", "=", expectedVersion)
      .executeTakeFirst();
    return result.numDeletedRows === 1n;
  }

  /** Current binding check for the configuration boundary; never trusts a browser-supplied tag chain. */
  async scopeBindingExists(scope: ReleaseRestrictionScope): Promise<boolean> {
    // Slot keys are configuration text, not rows: a rule may precede the slot it targets.
    if (scope.type === "global" || scope.type === "domain" || scope.type === "representation")
      return true;
    if (scope.type === "profile")
      return Boolean(
        await this.db
          .selectFrom("quality_profiles")
          .select("id")
          .where("id", "=", scope.id)
          .executeTakeFirst()
      );
    if (scope.type === "tag")
      return Boolean(
        await this.db
          .selectFrom("compat_tags")
          .select("id")
          .where("id", "=", Number(scope.id))
          .executeTakeFirst()
      );
    try {
      await this.resolveResource(scope.id, false);
      return true;
    } catch {
      return false;
    }
  }

  async effective(
    target: Pick<DecisionTarget, "resourceRef" | "domain" | "explanationContext">,
    profileId: string
  ): Promise<{
    rules: ReleaseRestrictionSnapshot[];
    context: ReleaseRestrictionContext;
  }> {
    if (!this.db.isTransaction) {
      const transaction = this.db.transaction();
      // One consistent read set: a tag edit cannot be spliced into an older rule snapshot.
      return (
        isPostgresDb(this.db) ? transaction.setIsolationLevel("repeatable read") : transaction
      ).execute((trx) => new ReleaseRestrictionRepository(trx).effective(target, profileId));
    }
    const rows = await this.db
      .selectFrom("release_restrictions")
      .selectAll()
      .where("enabled", "!=", 0)
      .orderBy("id")
      .limit(RELEASE_RESTRICTION_LIMIT + 1)
      .execute();
    const context: ReleaseRestrictionContext = {
      resourceRefs: [target.resourceRef],
      domains: target.domain === "anime" ? ["series", "anime"] : [target.domain],
      tagIds: [],
      profileId,
      representationSlot: target.explanationContext?.representationSlotKey ?? null,
    };
    const fence = (reason: string): ReleaseRestrictionSnapshot => ({
      id: "restriction-context",
      name: "Current restriction scope",
      version: null,
      configurationDigest: createHash("sha256")
        .update(JSON.stringify({ reason, context }))
        .digest("hex"),
      spec: null,
      invalidReason: reason,
    });
    if (
      (rows.length > 0 ||
        target.domain === "audiobook" ||
        target.resourceRef.startsWith("audiobook-edition:")) &&
      isPostgresDb(this.db)
    ) {
      if (!(await hasConsistentReadIsolation(this.db)))
        return {
          context,
          rules: [fence("current scope requires a repeatable-read or serializable transaction")],
        };
    }
    if (rows.length > RELEASE_RESTRICTION_LIMIT)
      return {
        context,
        rules: [fence("too many enabled rules; reduce configuration to 256 or fewer")],
      };
    const needsAudiobook =
      target.domain === "audiobook" || target.resourceRef.startsWith("audiobook-edition:");
    if (rows.length === 0 && !needsAudiobook) return { context, rules: [] };
    const scoped = rows.map((row) => ({
      ...decode(row),
      scope: releaseRestrictionScopeSchema.safeParse({ type: row.scope_type, id: row.scope_id }),
    }));
    const needsAnime =
      scoped.some(
        (r) => r.scope.success && r.scope.data.type === "domain" && r.scope.data.id === "anime"
      ) && ["series", "anime"].includes(target.domain);
    const needsCurrent =
      needsAudiobook ||
      needsAnime ||
      scoped.some((r) => r.scope.success && ["tag", "entity"].includes(r.scope.data.type));
    let contextFailure: ReleaseRestrictionSnapshot | null = null;
    if (needsCurrent) {
      try {
        const current = await this.resolveResource(target.resourceRef, needsAnime);
        if (
          current.domain !== target.domain &&
          !(current.domain === "series" && target.domain === "anime" && current.anime)
        ) {
          throw new Error("current target domain does not match the decision");
        }
        context.resourceRefs = current.refs.sort();
        context.domains = current.anime ? ["series", "anime"] : [current.domain];
        const tags = await this.db
          .selectFrom("resource_tags")
          .select("tag_id")
          .where("resource_ref", "in", context.resourceRefs)
          .execute();
        context.tagIds = [...new Set(tags.map((row) => row.tag_id))].sort((a, b) => a - b);
      } catch (error) {
        contextFailure = fence(
          error instanceof Error ? error.message : "current target context is unavailable"
        );
      }
    }
    const applicable = scoped
      .filter(({ scope }) => {
        // Existing indexed rules never silently start filtering Soulseek peer folders: Music
        // applies only rules written for it (the music domain, or one album/artist). Global,
        // profile, shared-tag and unreadable rows predate Music scopes and stay indexed-only.
        if (target.domain === "music")
          return (
            scope.success &&
            ((scope.data.type === "domain" && scope.data.id === "music") ||
              (scope.data.type === "entity" && context.resourceRefs.includes(scope.data.id)))
          );
        if (!scope.success) return true; // An unknown scope cannot safely be proven irrelevant.
        const s = scope.data;
        if (s.type === "global") return true;
        if (s.type === "profile") return s.id === profileId;
        if (s.type === "domain") return context.domains.includes(s.id);
        if (s.type === "tag") return context.tagIds.includes(Number(s.id));
        // Slot keys compare case-insensitively (book formats are stored lowercase).
        if (s.type === "representation")
          return context.representationSlot?.toLowerCase() === s.id.toLowerCase();
        return context.resourceRefs.includes(s.id);
      })
      .map(({ snapshot }) => snapshot);
    return { context, rules: [...applicable, ...(contextFailure ? [contextFailure] : [])] };
  }

  /** Explicit preview-domain validation uses the same current parent/classification resolver. */
  async currentIndexedDomains(resourceRef: string): Promise<string[]> {
    const current = await this.resolveResource(resourceRef, true);
    return current.anime ? ["series", "anime"] : [current.domain];
  }

  /** ST040: current domains (anime-aware) and tag ids of a target, for delay-profile scoping. */
  async currentScopeContext(resourceRef: string): Promise<{ domains: string[]; tagIds: number[] }> {
    const current = await this.resolveResource(resourceRef, false);
    const tags = await this.db
      .selectFrom("resource_tags")
      .select("tag_id")
      .where("resource_ref", "in", current.refs)
      .execute();
    return {
      domains: current.anime ? ["series", "anime"] : [current.domain],
      tagIds: [...new Set(tags.map((row) => row.tag_id))].sort((a, b) => a - b),
    };
  }

  private async resolveResource(
    ref: string,
    requireAnime: boolean
  ): Promise<{
    refs: string[];
    domain: string;
    anime?: boolean;
  }> {
    const [kind, id, season, ...extra] = ref.split(":");
    if (!id || extra.length || (season !== undefined && kind !== "season"))
      throw new Error("current target context is unavailable");
    const missing = () => {
      throw new Error("current target context is unavailable");
    };
    if (kind === "album") {
      const album = await this.db
        .selectFrom("album_groups")
        .select("artist_identity_id")
        .where("identity_id", "=", id)
        .executeTakeFirst();
      if (!album || season !== undefined) return missing();
      return { refs: [ref, `artist:${album.artist_identity_id}`], domain: "music" };
    }
    if (kind === "artist") {
      if (
        season !== undefined ||
        !(await this.db
          .selectFrom("artists")
          .select("identity_id")
          .where("identity_id", "=", id)
          .executeTakeFirst())
      )
        return missing();
      return { refs: [ref], domain: "music" };
    }
    if (kind === "movie") {
      if (
        !(await this.db
          .selectFrom("movies")
          .select("identity_id")
          .where("identity_id", "=", id)
          .executeTakeFirst())
      )
        missing();
      return { refs: [ref], domain: "movie" };
    }
    if (kind === "series" || kind === "episode" || kind === "season") {
      let seriesId = id;
      if (kind === "episode") {
        const episode = await this.db
          .selectFrom("episodes")
          .select("series_identity_id")
          .where("identity_id", "=", id)
          .executeTakeFirst();
        if (!episode) return missing();
        seriesId = episode.series_identity_id;
      } else if (kind === "season") {
        if (season === undefined || !/^\d{1,4}$/.test(season)) return missing();
        const present = await this.db
          .selectFrom("seasons")
          .select("id")
          .where("series_identity_id", "=", id)
          .where("season_number", "=", Number(season))
          .executeTakeFirst();
        if (!present) return missing();
      }
      const series = await this.db
        .selectFrom("series")
        .select("monitor_policy")
        .where("identity_id", "=", seriesId)
        .executeTakeFirst();
      if (!series) return missing();
      let anime = false;
      if (series.monitor_policy !== null) {
        try {
          const policy: unknown = JSON.parse(series.monitor_policy);
          if (!policy || typeof policy !== "object" || Array.isArray(policy))
            throw new Error("invalid");
          const type = (policy as Record<string, unknown>).seriesType;
          if (typeof type !== "string" || !["standard", "daily", "anime"].includes(type))
            throw new Error("invalid");
          anime = type === "anime";
        } catch {
          if (requireAnime) throw new Error("current Series classification is unavailable");
        }
      }
      return { refs: [...new Set([ref, `series:${seriesId}`])], domain: "series", anime };
    }
    if (kind === "book-work" || kind === "book-edition") {
      let workId = id;
      if (kind === "book-edition") {
        const edition = await this.db
          .selectFrom("book_editions")
          .select("work_identity_id")
          .where("id", "=", id)
          .executeTakeFirst();
        if (!edition) return missing();
        workId = edition.work_identity_id;
      }
      if (
        !(await this.db
          .selectFrom("works")
          .select("identity_id")
          .where("identity_id", "=", workId)
          .executeTakeFirst())
      )
        return missing();
      return { refs: [...new Set([ref, `book-work:${workId}`])], domain: "book" };
    }
    if (kind === "audiobook-edition") {
      const edition = await this.db
        .selectFrom("audiobook_editions as e")
        .innerJoin("media_identities as ei", "ei.id", "e.identity_id")
        .innerJoin("works as w", "w.identity_id", "e.work_identity_id")
        .innerJoin("media_identities as wi", "wi.id", "w.identity_id")
        .innerJoin("authors as a", "a.identity_id", "w.author_identity_id")
        .innerJoin("media_identities as ai", "ai.id", "a.identity_id")
        .select(["w.identity_id as workId", "a.identity_id as authorId"])
        .where("e.identity_id", "=", id)
        .where("ei.kind", "=", "audiobook-edition")
        .where("wi.kind", "=", "work")
        .where("ai.kind", "=", "author")
        .executeTakeFirst();
      if (!edition) return missing();
      return {
        refs: [ref, `book-work:${edition.workId}`, `author:${edition.authorId}`],
        domain: "audiobook",
      };
    }
    if (["comic-issue", "comic-volume", "comic-series"].includes(kind!)) {
      let seriesId = id;
      if (kind === "comic-issue") {
        const issue = await this.db
          .selectFrom("comic_issues")
          .select("series_identity_id")
          .where("identity_id", "=", id)
          .executeTakeFirst();
        if (!issue) return missing();
        seriesId = issue.series_identity_id;
      }
      if (
        !(await this.db
          .selectFrom("comic_series")
          .select("identity_id")
          .where("identity_id", "=", seriesId)
          .executeTakeFirst())
      )
        return missing();
      return {
        refs: [...new Set([ref, `comic-volume:${seriesId}`, `comic-series:${seriesId}`])],
        domain: "comic",
      };
    }
    return missing();
  }
}
