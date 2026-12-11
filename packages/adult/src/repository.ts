import type { Db } from "@mediarr/database";
import { nowIso, sql } from "@mediarr/database";
import { IdentityRepository } from "@mediarr/domain";

/**
 * Optional adult domain library (master TODO 258): studios, performers and items (scenes and
 * movies) on the identity graph. Every identity kind and resource ref starts with `adult-`, which
 * is what the privacy boundary filters on. This repository never emits events or jobs itself.
 */
export type AdultContentKind = "scene" | "movie";

export interface AdultStudioRow {
  identityId: string;
  name: string;
  parentIdentityId: string | null;
  stashdbId: string | null;
  url: string | null;
  imageUrl: string | null;
}

export interface AdultPerformerRow {
  identityId: string;
  name: string;
  disambiguation: string | null;
  aliases: string[];
  gender: string | null;
  stashdbId: string | null;
  imageUrl: string | null;
}

export interface AdultItemRow {
  identityId: string;
  resourceRef: string;
  kind: AdultContentKind;
  title: string;
  studio: { identityId: string; name: string } | null;
  releaseDate: string | null;
  code: string | null;
  details: string | null;
  durationSeconds: number | null;
  imageUrl: string | null;
  stashdbId: string | null;
  performers: { identityId: string; name: string; asName: string | null }[];
  monitored: boolean;
  wanted: boolean;
  fileAssetId: string | null;
  qualityProfileId: string | null;
  lastSearchAt: string | null;
  lastError: string | null;
}

export const adultItemRef = (kind: AdultContentKind, identityId: string) =>
  `adult-${kind}:${identityId}`;

/** Parse `adult-scene:<id>` / `adult-movie:<id>`; null for anything else. */
export function parseAdultItemRef(ref: string): { kind: AdultContentKind; identityId: string } | null {
  const match = /^adult-(scene|movie):([0-9a-f-]{36})$/i.exec(ref);
  return match ? { kind: match[1] as AdultContentKind, identityId: match[2]!.toLowerCase() } : null;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const json = (value: string | null): string[] => {
  try {
    const parsed = value ? (JSON.parse(value) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
};

export class AdultLibraryError extends Error {
  constructor(
    message: string,
    readonly code: "not_found" | "conflict" | "invalid"
  ) {
    super(message);
    this.name = "AdultLibraryError";
  }
}

export class AdultRepository {
  constructor(private readonly db: Db) {}

  async createStudio(input: {
    name: string;
    parentIdentityId?: string | null;
    stashdbId?: string | null;
    url?: string | null;
    imageUrl?: string | null;
  }): Promise<string> {
    const name = input.name.trim();
    if (!name) throw new AdultLibraryError("A studio needs a name", "invalid");
    if (input.stashdbId) {
      const existing = await this.db
        .selectFrom("adult_studios")
        .select("identity_id")
        .where("stashdb_id", "=", input.stashdbId)
        .executeTakeFirst();
      if (existing) return existing.identity_id;
    }
    if (input.parentIdentityId) await this.studio(input.parentIdentityId);
    const identityId = await new IdentityRepository(this.db).create("adult-studio");
    const now = nowIso();
    await this.db
      .insertInto("adult_studios")
      .values({
        identity_id: identityId,
        name,
        parent_identity_id: input.parentIdentityId ?? null,
        stashdb_id: input.stashdbId ?? null,
        url: input.url ?? null,
        image_url: input.imageUrl ?? null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    return identityId;
  }

  async studio(identityId: string): Promise<AdultStudioRow> {
    const row = await this.db
      .selectFrom("adult_studios")
      .selectAll()
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    if (!row) throw new AdultLibraryError("Studio not found", "not_found");
    return {
      identityId: row.identity_id,
      name: row.name,
      parentIdentityId: row.parent_identity_id,
      stashdbId: row.stashdb_id,
      url: row.url,
      imageUrl: row.image_url,
    };
  }

  async listStudios(): Promise<(AdultStudioRow & { itemCount: number })[]> {
    const rows = await this.db
      .selectFrom("adult_studios as s")
      .leftJoin("adult_scenes as i", "i.studio_identity_id", "s.identity_id")
      .select([
        "s.identity_id",
        "s.name",
        "s.parent_identity_id",
        "s.stashdb_id",
        "s.url",
        "s.image_url",
        sql<number>`count(i.identity_id)`.as("item_count"),
      ])
      .groupBy(["s.identity_id", "s.name", "s.parent_identity_id", "s.stashdb_id", "s.url", "s.image_url"])
      .orderBy("s.name")
      .limit(1000)
      .execute();
    return rows.map((row) => ({
      identityId: row.identity_id,
      name: row.name,
      parentIdentityId: row.parent_identity_id,
      stashdbId: row.stashdb_id,
      url: row.url,
      imageUrl: row.image_url,
      itemCount: Number(row.item_count),
    }));
  }

  async createPerformer(input: {
    name: string;
    disambiguation?: string | null;
    aliases?: string[];
    gender?: string | null;
    stashdbId?: string | null;
    imageUrl?: string | null;
  }): Promise<string> {
    const name = input.name.trim();
    if (!name) throw new AdultLibraryError("A performer needs a name", "invalid");
    if (input.stashdbId) {
      const existing = await this.db
        .selectFrom("adult_performers")
        .select("identity_id")
        .where("stashdb_id", "=", input.stashdbId)
        .executeTakeFirst();
      if (existing) return existing.identity_id;
    }
    const identityId = await new IdentityRepository(this.db).create("adult-performer");
    const now = nowIso();
    await this.db
      .insertInto("adult_performers")
      .values({
        identity_id: identityId,
        name,
        disambiguation: input.disambiguation ?? null,
        aliases: JSON.stringify((input.aliases ?? []).map((alias) => alias.trim()).filter(Boolean)),
        gender: input.gender ?? null,
        stashdb_id: input.stashdbId ?? null,
        image_url: input.imageUrl ?? null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    return identityId;
  }

  async listPerformers(): Promise<(AdultPerformerRow & { itemCount: number })[]> {
    const rows = await this.db
      .selectFrom("adult_performers as p")
      .leftJoin("adult_scene_performers as sp", "sp.performer_identity_id", "p.identity_id")
      .select([
        "p.identity_id",
        "p.name",
        "p.disambiguation",
        "p.aliases",
        "p.gender",
        "p.stashdb_id",
        "p.image_url",
        sql<number>`count(sp.scene_identity_id)`.as("item_count"),
      ])
      .groupBy([
        "p.identity_id",
        "p.name",
        "p.disambiguation",
        "p.aliases",
        "p.gender",
        "p.stashdb_id",
        "p.image_url",
      ])
      .orderBy("p.name")
      .limit(1000)
      .execute();
    return rows.map((row) => ({
      identityId: row.identity_id,
      name: row.name,
      disambiguation: row.disambiguation,
      aliases: json(row.aliases),
      gender: row.gender,
      stashdbId: row.stashdb_id,
      imageUrl: row.image_url,
      itemCount: Number(row.item_count),
    }));
  }

  /** Create a scene or movie; a StashDB id already present returns the existing item. */
  async createItem(input: {
    kind: AdultContentKind;
    title: string;
    studioIdentityId?: string | null;
    releaseDate?: string | null;
    code?: string | null;
    details?: string | null;
    durationSeconds?: number | null;
    imageUrl?: string | null;
    stashdbId?: string | null;
    performers?: { identityId: string; asName?: string | null }[];
    monitored?: boolean;
  }): Promise<string> {
    const title = input.title.trim();
    if (!title) throw new AdultLibraryError("An item needs a title", "invalid");
    if (input.releaseDate && !DATE.test(input.releaseDate))
      throw new AdultLibraryError("The release date must be YYYY-MM-DD", "invalid");
    if (input.stashdbId) {
      const existing = await this.db
        .selectFrom("adult_scenes")
        .select("identity_id")
        .where("stashdb_id", "=", input.stashdbId)
        .executeTakeFirst();
      if (existing) return existing.identity_id;
    }
    const studio = input.studioIdentityId ? await this.studio(input.studioIdentityId) : null;
    const performers = await this.#performers(input.performers ?? []);
    const monitored = input.monitored ?? true;
    const write = async (trx: Db) => {
      const identityId = await new IdentityRepository(trx).create(
        input.kind === "movie" ? "adult-movie" : "adult-scene"
      );
      const now = nowIso();
      await trx
        .insertInto("adult_scenes")
        .values({
          identity_id: identityId,
          content_kind: input.kind,
          title,
          studio: studio?.name ?? null,
          site: null,
          studio_identity_id: studio?.identityId ?? null,
          release_date: input.releaseDate ?? null,
          code: input.code ?? null,
          details: input.details ?? null,
          duration_seconds: input.durationSeconds ?? null,
          image_url: input.imageUrl ?? null,
          stashdb_id: input.stashdbId ?? null,
          performers: JSON.stringify(performers.map((p) => p.asName ?? p.name)),
          monitored: monitored ? 1 : 0,
          wanted: monitored ? 1 : 0,
          file_asset_id: null,
          quality_profile_id: null,
          last_search_at: null,
          last_error: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
      if (performers.length)
        await trx
          .insertInto("adult_scene_performers")
          .values(
            performers.map((p) => ({
              scene_identity_id: identityId,
              performer_identity_id: p.identityId,
              as_name: p.asName,
            }))
          )
          .execute();
      return identityId;
    };
    // Join a caller's transaction (route admission) instead of nesting one.
    return this.db.isTransaction ? write(this.db) : this.db.transaction().execute(write);
  }

  async #performers(input: { identityId: string; asName?: string | null }[]) {
    const unique = [...new Map(input.map((p) => [p.identityId, p])).values()];
    if (!unique.length) return [];
    const rows = await this.db
      .selectFrom("adult_performers")
      .select(["identity_id", "name"])
      .where(
        "identity_id",
        "in",
        unique.map((p) => p.identityId)
      )
      .execute();
    const names = new Map(rows.map((row) => [row.identity_id, row.name]));
    return unique.map((p) => {
      const name = names.get(p.identityId);
      if (!name) throw new AdultLibraryError("A performer was not found", "not_found");
      return { identityId: p.identityId, name, asName: p.asName?.trim() || null };
    });
  }

  async item(identityId: string): Promise<AdultItemRow> {
    const [row] = await this.#items((query) => query.where("i.identity_id", "=", identityId));
    if (!row) throw new AdultLibraryError("Item not found", "not_found");
    return row;
  }

  async listItems(
    filter: {
      kind?: AdultContentKind;
      studioIdentityId?: string;
      performerIdentityId?: string;
      wanted?: boolean;
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<{ items: AdultItemRow[]; total: number }> {
    const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
    const offset = Math.max(filter.offset ?? 0, 0);
    let count = this.db.selectFrom("adult_scenes as i").select(sql<number>`count(*)`.as("n"));
    if (filter.kind) count = count.where("i.content_kind", "=", filter.kind);
    if (filter.studioIdentityId) count = count.where("i.studio_identity_id", "=", filter.studioIdentityId);
    if (filter.wanted !== undefined)
      count = count.where("i.wanted", "=", filter.wanted ? 1 : 0).where("i.file_asset_id", "is", null);
    if (filter.performerIdentityId) {
      const performer = filter.performerIdentityId;
      count = count.where((eb) =>
        eb.exists(
          eb
            .selectFrom("adult_scene_performers as sp")
            .select("sp.scene_identity_id")
            .whereRef("sp.scene_identity_id", "=", "i.identity_id")
            .where("sp.performer_identity_id", "=", performer)
        )
      );
    }
    const total = Number((await count.executeTakeFirst())?.n ?? 0);
    const items = await this.#items((query) => {
      let q = query;
      if (filter.kind) q = q.where("i.content_kind", "=", filter.kind);
      if (filter.studioIdentityId) q = q.where("i.studio_identity_id", "=", filter.studioIdentityId);
      if (filter.wanted !== undefined)
        q = q.where("i.wanted", "=", filter.wanted ? 1 : 0).where("i.file_asset_id", "is", null);
      if (filter.performerIdentityId) {
        const performer = filter.performerIdentityId;
        q = q.where((eb) =>
          eb.exists(
            eb
              .selectFrom("adult_scene_performers as sp")
              .select("sp.scene_identity_id")
              .whereRef("sp.scene_identity_id", "=", "i.identity_id")
              .where("sp.performer_identity_id", "=", performer)
          )
        );
      }
      return q
        .orderBy(sql`coalesce(i.release_date, '')`, "desc")
        .orderBy("i.title")
        .limit(limit)
        .offset(offset);
    });
    return { items, total };
  }

  async #items(
    shape: (
      query: ReturnType<AdultRepository["baseItems"]>
    ) => ReturnType<AdultRepository["baseItems"]>
  ): Promise<AdultItemRow[]> {
    const rows = await shape(this.baseItems()).execute();
    if (!rows.length) return [];
    const performers = await this.db
      .selectFrom("adult_scene_performers as sp")
      .innerJoin("adult_performers as p", "p.identity_id", "sp.performer_identity_id")
      .select(["sp.scene_identity_id", "p.identity_id", "p.name", "sp.as_name"])
      .where(
        "sp.scene_identity_id",
        "in",
        rows.map((row) => row.identity_id)
      )
      .orderBy("p.name")
      .execute();
    return rows.map((row) => ({
      identityId: row.identity_id,
      resourceRef: adultItemRef(row.content_kind, row.identity_id),
      kind: row.content_kind,
      title: row.title,
      studio:
        row.studio_identity_id && row.studio_name
          ? { identityId: row.studio_identity_id, name: row.studio_name }
          : null,
      releaseDate: row.release_date,
      code: row.code,
      details: row.details,
      durationSeconds: row.duration_seconds,
      imageUrl: row.image_url,
      stashdbId: row.stashdb_id,
      performers: performers
        .filter((p) => p.scene_identity_id === row.identity_id)
        .map((p) => ({ identityId: p.identity_id, name: p.name, asName: p.as_name })),
      monitored: Number(row.monitored) === 1,
      wanted: Number(row.wanted) === 1 && row.file_asset_id === null,
      fileAssetId: row.file_asset_id,
      qualityProfileId: row.quality_profile_id,
      lastSearchAt: row.last_search_at,
      lastError: row.last_error,
    }));
  }

  baseItems() {
    return this.db
      .selectFrom("adult_scenes as i")
      .leftJoin("adult_studios as s", "s.identity_id", "i.studio_identity_id")
      .select([
        "i.identity_id",
        "i.content_kind",
        "i.title",
        "i.studio_identity_id",
        "s.name as studio_name",
        "i.release_date",
        "i.code",
        "i.details",
        "i.duration_seconds",
        "i.image_url",
        "i.stashdb_id",
        "i.monitored",
        "i.wanted",
        "i.file_asset_id",
        "i.quality_profile_id",
        "i.last_search_at",
        "i.last_error",
      ]);
  }

  /** Monitoring an item without a file makes it wanted; unmonitoring stops wanting it. */
  async setMonitored(identityId: string, monitored: boolean): Promise<AdultItemRow> {
    const current = await this.item(identityId);
    await this.db
      .updateTable("adult_scenes")
      .set({
        monitored: monitored ? 1 : 0,
        wanted: monitored && current.fileAssetId === null ? 1 : 0,
        updated_at: nowIso(),
      })
      .where("identity_id", "=", identityId)
      .execute();
    return this.item(identityId);
  }

  /** Delete a catalogue entry that has no file (removing a file goes through the journal). */
  async deleteItem(identityId: string): Promise<void> {
    const current = await this.item(identityId);
    if (current.fileAssetId)
      throw new AdultLibraryError(
        "This item has a file; remove the file through the reviewed deletion first",
        "conflict"
      );
    if (current.stashdbId) {
      // A StashDB scene would come back through a follow: keep it as an unmonitored entry instead,
      // which `importStashScene` finds by its StashDB id and never wants again.
      await this.db
        .updateTable("adult_scenes")
        .set({ monitored: 0, wanted: 0, updated_at: nowIso() })
        .where("identity_id", "=", identityId)
        .execute();
      return;
    }
    await this.db.deleteFrom("media_identities").where("id", "=", identityId).execute();
  }
}
