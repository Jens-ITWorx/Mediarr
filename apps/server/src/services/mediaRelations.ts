import { applicationMessage } from "@mediarr/contracts/api-messages";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { parseGameName } from "@mediarr/domain";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, sql, type Db } from "@mediarr/database";

/**
 * Related Media Graph (master TODO 356, 345): operator-curated, directed links between library
 * items across domains, shown on both items (the target sees the inverse wording). Metadata only:
 * a link never monitors, searches or touches files.
 */
export const RELATION_KINDS = {
  soundtrack: { forward: "Soundtrack", inverse: "Soundtrack of" },
  adaptation: { forward: "Adapted as", inverse: "Adaptation of" },
  sequel: { forward: "Sequel", inverse: "Sequel to" },
  companion: { forward: "Companion", inverse: "Companion to" },
  related: { forward: "Related", inverse: "Related" },
  // TODO 348: an artist/album/track and its video (a creator media item)
  "music-video": { forward: "Music video", inverse: "Music video of" },
  "live-performance": { forward: "Live performance", inverse: "Live performance of" },
} as const;
export type RelationKind = keyof typeof RELATION_KINDS;

const REF =
  /^(movie|series|album|artist|track|book-work|audiobook-edition|comic|game|creator-media):[0-9a-f-]{36}$/;
/** SN108: the item references a related-media link can point at. */
export const RELATION_REF = REF;

export const relationInputSchema = z
  .object({
    fromRef: z.string().regex(REF),
    toRef: z.string().regex(REF),
    kind: z.enum(Object.keys(RELATION_KINDS) as [RelationKind, ...RelationKind[]]),
  })
  .strict()
  .refine((value) => value.fromRef !== value.toRef, "An item cannot be related to itself");

export interface RelatedItem {
  ref: string;
  domain: string;
  title: string;
  route: string | null;
}

/** SN108: title and web route of a library item for the franchise page (null when removed). */
export async function describeRelatedItem(db: Db, ref: string): Promise<RelatedItem | null> {
  return describe(db, ref);
}

/** Title and web route of a library item, or null when it no longer exists. */
async function describe(db: Db, ref: string): Promise<RelatedItem | null> {
  const [domain, id] = [ref.slice(0, ref.lastIndexOf(":")), ref.slice(ref.lastIndexOf(":") + 1)];
  const one = async <T>(query: Promise<T | undefined>) => (await query) ?? null;
  switch (domain) {
    case "movie": {
      const row = await one(
        db.selectFrom("movies").select("title").where("identity_id", "=", id).executeTakeFirst()
      );
      return row && { ref, domain: "Movie", title: row.title, route: `/movie/${id}` };
    }
    case "series": {
      const row = await one(
        db.selectFrom("series").select("title").where("identity_id", "=", id).executeTakeFirst()
      );
      return row && { ref, domain: "Series", title: row.title, route: `/series/${id}` };
    }
    case "album": {
      const row = await one(
        db
          .selectFrom("album_groups as a")
          .innerJoin("artists as r", "r.identity_id", "a.artist_identity_id")
          .select(["a.title", "r.name", "r.identity_id as artistId"])
          .where("a.identity_id", "=", id)
          .executeTakeFirst()
      );
      return (
        row && {
          ref,
          domain: "Album",
          title: `${row.name} — ${row.title}`,
          route: `/music/artists/${row.artistId}`,
        }
      );
    }
    case "artist": {
      const row = await one(
        db.selectFrom("artists").select("name").where("identity_id", "=", id).executeTakeFirst()
      );
      return row && { ref, domain: "Artist", title: row.name, route: `/music/artists/${id}` };
    }
    case "track": {
      const row = await one(
        db
          .selectFrom("tracks as t")
          .innerJoin("album_editions as e", "e.id", "t.album_edition_id")
          .innerJoin("album_groups as a", "a.identity_id", "e.album_group_identity_id")
          .innerJoin("artists as r", "r.identity_id", "a.artist_identity_id")
          .select(["t.title", "a.title as album", "r.name", "r.identity_id as artistId"])
          .where("t.id", "=", id)
          .executeTakeFirst()
      );
      return (
        row && {
          ref,
          domain: "Track",
          title: `${row.name} — ${row.title} (${row.album})`,
          route: `/music/artists/${row.artistId}`,
        }
      );
    }
    case "creator-media": {
      const row = await one(
        db
          .selectFrom("creator_media")
          .select("title")
          .where("identity_id", "=", id)
          .executeTakeFirst()
      );
      return row && { ref, domain: "Video", title: row.title, route: `/creator-media/${id}` };
    }
    case "book-work": {
      const row = await one(
        db.selectFrom("works").select("title").where("identity_id", "=", id).executeTakeFirst()
      );
      return row && { ref, domain: "Book", title: row.title, route: `/books/${id}` };
    }
    case "audiobook-edition": {
      const row = await one(
        db
          .selectFrom("audiobook_editions as e")
          .innerJoin("works as w", "w.identity_id", "e.work_identity_id")
          .select("w.title")
          .where("e.identity_id", "=", id)
          .executeTakeFirst()
      );
      return row && { ref, domain: "Audiobook", title: row.title, route: `/audiobooks/${id}` };
    }
    case "comic": {
      const row = await one(
        db
          .selectFrom("comic_series")
          .select("title")
          .where("identity_id", "=", id)
          .executeTakeFirst()
      );
      return row && { ref, domain: "Comic", title: row.title, route: `/comics/${id}` };
    }
    case "game": {
      const row = await one(
        db.selectFrom("games").select("title").where("identity_id", "=", id).executeTakeFirst()
      );
      return row && { ref, domain: "Game", title: parseGameName(row.title).title, route: `/games/${id}` };
    }
    default:
      return null;
  }
}

export async function listRelations(db: Db, ref: string) {
  if (!REF.test(ref))
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.unsupported_item_reference_d1c62c7469"), 400);
  const rows = await db
    .selectFrom("media_relations")
    .selectAll()
    .where((eb) => eb.or([eb("from_ref", "=", ref), eb("to_ref", "=", ref)]))
    .orderBy("created_at")
    .execute();
  const relations = [];
  for (const row of rows) {
    const outgoing = row.from_ref === ref;
    const other = await describe(db, outgoing ? row.to_ref : row.from_ref);
    if (!other) continue; // the other item was removed; the link is dormant, never shown broken
    const kind = (RELATION_KINDS as Record<string, { forward: string; inverse: string }>)[row.kind];
    relations.push({
      id: row.id,
      kind: row.kind,
      label: kind ? (outgoing ? kind.forward : kind.inverse) : row.kind,
      item: other,
    });
  }
  return { ref, relations };
}

/** Title search across the domains links can point at, for the link picker. */
export async function searchRelationCandidates(db: Db, query: string) {
  const needle = `%${query
    .trim()
    .toLowerCase()
    .replace(/[%_\\]/g, "")}%`;
  if (needle.length < 4) return { candidates: [] };
  const like = <T extends string>(column: T) =>
    sql<boolean>`lower(${sql.ref(column)}) like ${needle}`;
  const candidates: RelatedItem[] = [];
  const add = async (refs: { id: string }[], domain: string) => {
    for (const row of refs) {
      const item = await describe(db, `${domain}:${row.id}`);
      if (item) candidates.push(item);
    }
  };
  await add(
    await db
      .selectFrom("movies")
      .select("identity_id as id")
      .where(like("title"))
      .limit(5)
      .execute(),
    "movie"
  );
  await add(
    await db
      .selectFrom("series")
      .select("identity_id as id")
      .where(like("title"))
      .limit(5)
      .execute(),
    "series"
  );
  await add(
    await db
      .selectFrom("album_groups")
      .select("identity_id as id")
      .where(like("title"))
      .limit(5)
      .execute(),
    "album"
  );
  await add(
    await db
      .selectFrom("artists")
      .select("identity_id as id")
      .where(like("name"))
      .limit(5)
      .execute(),
    "artist"
  );
  await add(
    await db.selectFrom("tracks").select("id").where(like("title")).limit(5).execute(),
    "track"
  );
  await add(
    await db
      .selectFrom("creator_media")
      .select("identity_id as id")
      .where(like("title"))
      .limit(5)
      .execute(),
    "creator-media"
  );
  await add(
    await db
      .selectFrom("audiobook_editions as e")
      .innerJoin("works as w", "w.identity_id", "e.work_identity_id")
      .select("e.identity_id as id")
      .where(like("w.title"))
      .limit(5)
      .execute(),
    "audiobook-edition"
  );
  await add(
    await db
      .selectFrom("works")
      .select("identity_id as id")
      .where(like("title"))
      .limit(5)
      .execute(),
    "book-work"
  );
  await add(
    await db
      .selectFrom("comic_series")
      .select("identity_id as id")
      .where(like("title"))
      .limit(5)
      .execute(),
    "comic"
  );
  await add(
    await db
      .selectFrom("games")
      .select("identity_id as id")
      .where(like("title"))
      .limit(5)
      .execute(),
    "game"
  );
  return { candidates };
}

export async function createRelation(
  db: Db,
  raw: unknown,
  actorId: string,
  authorize: (transaction: Db) => Promise<void>
) {
  const parsed = relationInputSchema.safeParse(raw);
  if (!parsed.success)
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.choose_two_different_library_items_6dc05de88b"),
      400
    );
  const id = randomUUID();
  await db.transaction().execute(async (trx) => {
    await authorize(trx);
    for (const ref of [parsed.data.fromRef, parsed.data.toRef])
      if (!(await describe(trx, ref)))
        throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.one_of_the_items_is_0a54025e2e"), 404);
    // "related" is symmetric: B → A counts as the same link as A → B.
    const duplicate = await trx
      .selectFrom("media_relations")
      .select("id")
      .where("kind", "=", parsed.data.kind)
      .where((eb) =>
        eb.or([
          eb.and([eb("from_ref", "=", parsed.data.fromRef), eb("to_ref", "=", parsed.data.toRef)]),
          ...(parsed.data.kind === "related"
            ? [
                eb.and([
                  eb("from_ref", "=", parsed.data.toRef),
                  eb("to_ref", "=", parsed.data.fromRef),
                ]),
              ]
            : []),
        ])
      )
      .executeTakeFirst();
    if (duplicate)
      throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.these_items_are_already_linked_817abb5a4d"), 409);
    const inserted = await trx
      .insertInto("media_relations")
      .values({
        id,
        from_ref: parsed.data.fromRef,
        to_ref: parsed.data.toRef,
        kind: parsed.data.kind,
        created_by: actorId,
        created_at: nowIso(),
      })
      .onConflict((conflict) => conflict.columns(["from_ref", "to_ref", "kind"]).doNothing())
      .executeTakeFirst();
    // A concurrent identical link won the unique index: report it as the duplicate it is.
    if (Number(inserted.numInsertedOrUpdatedRows ?? 1) === 0)
      throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.these_items_are_already_linked_817abb5a4d"), 409);
  });
  return { id };
}

export async function deleteRelation(
  db: Db,
  id: string,
  authorize: (transaction: Db) => Promise<void>
) {
  await db.transaction().execute(async (trx) => {
    await authorize(trx);
    const removed = await trx.deleteFrom("media_relations").where("id", "=", id).executeTakeFirst();
    if (Number(removed.numDeletedRows ?? 0) === 0)
      throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.link_not_found_6e77881e6b"), 404);
  });
  return { deleted: true as const };
}

// -- SN105: suggested links from the library's own metadata -------------------------------------

const SOUNDTRACK_MARKER =
  /\b(original (motion picture |television |series |game )?soundtrack|soundtrack|o\.?s\.?t\.?|music from( and inspired by)?( the)?( motion picture| film| series)?|score)\b/i;

/**
 * SN105: the comparable core of a title — lower case, accents and punctuation folded away, a
 * soundtrack/score marker and a trailing year removed, a leading article dropped. "Dune (Original
 * Motion Picture Soundtrack)" and "Dune (2021)" both become "dune".
 */
export function titleCore(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[([][^)\]]*(soundtrack|score|music from|o\.?s\.?t)[^)\]]*[)\]]/gi, " ")
    .replace(SOUNDTRACK_MARKER, " ")
    .replace(/[([]\s*(19|20)\d{2}\s*[)\]]/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/^(the|a|an|de|het|een)\s+/, "")
    .replace(/\s+(19|20)\d{2}$/, "")
    .trim();
}

type SuggestDomain = "movie" | "series" | "album" | "book-work" | "audiobook-edition" | "comic" | "game";
const SCREEN = new Set<SuggestDomain>(["movie", "series"]);
const WRITTEN = new Set<SuggestDomain>(["book-work", "audiobook-edition", "comic"]);

/**
 * The link kind and direction two same-titled items suggest, or null when the pair says nothing.
 * Screen ↔ soundtrack album: the screen item has the soundtrack. Book/audiobook/comic ↔ screen:
 * the written work is adapted as the screen item. Screen ↔ game: related.
 */
export function suggestedKind(
  a: { domain: SuggestDomain; ref: string; title: string },
  b: { domain: SuggestDomain; ref: string; title: string }
): { fromRef: string; toRef: string; kind: RelationKind } | null {
  if (SCREEN.has(a.domain) && b.domain === "album" && SOUNDTRACK_MARKER.test(b.title)) return { fromRef: a.ref, toRef: b.ref, kind: "soundtrack" };
  if (SCREEN.has(b.domain) && a.domain === "album" && SOUNDTRACK_MARKER.test(a.title)) return { fromRef: b.ref, toRef: a.ref, kind: "soundtrack" };
  if (WRITTEN.has(a.domain) && SCREEN.has(b.domain)) return { fromRef: a.ref, toRef: b.ref, kind: "adaptation" };
  if (WRITTEN.has(b.domain) && SCREEN.has(a.domain)) return { fromRef: b.ref, toRef: a.ref, kind: "adaptation" };
  if ((SCREEN.has(a.domain) && b.domain === "game") || (SCREEN.has(b.domain) && a.domain === "game")) return { fromRef: a.ref, toRef: b.ref, kind: "related" };
  return null;
}

async function rawTitles(db: Db, domain: SuggestDomain, needle: string | null, ids: string[] | null, limit: number) {
  const where = <T extends string>(column: T) => (needle ? sql<boolean>`lower(${sql.ref(column)}) like ${needle}` : sql<boolean>`1=1`);
  switch (domain) {
    case "movie":
      return db.selectFrom("movies").select(["identity_id as id", "title"]).where(where("title")).$if(ids !== null, (q) => q.where("identity_id", "in", ids!)).limit(limit).execute();
    case "series":
      return db.selectFrom("series").select(["identity_id as id", "title"]).where(where("title")).$if(ids !== null, (q) => q.where("identity_id", "in", ids!)).limit(limit).execute();
    case "album":
      return db.selectFrom("album_groups").select(["identity_id as id", "title"]).where(where("title")).$if(ids !== null, (q) => q.where("identity_id", "in", ids!)).limit(limit).execute();
    case "book-work":
      return db.selectFrom("works").select(["identity_id as id", "title"]).where(where("title")).$if(ids !== null, (q) => q.where("identity_id", "in", ids!)).limit(limit).execute();
    case "audiobook-edition":
      return db
        .selectFrom("audiobook_editions as e")
        .innerJoin("works as w", "w.identity_id", "e.work_identity_id")
        .select(["e.identity_id as id", "w.title as title"])
        .where(where("w.title"))
        .$if(ids !== null, (q) => q.where("e.identity_id", "in", ids!))
        .limit(limit)
        .execute();
    case "comic":
      return db.selectFrom("comic_series").select(["identity_id as id", "title"]).where(where("title")).$if(ids !== null, (q) => q.where("identity_id", "in", ids!)).limit(limit).execute();
    case "game":
      return db.selectFrom("games").select(["identity_id as id", "title"]).where(where("title")).$if(ids !== null, (q) => q.where("identity_id", "in", ids!)).limit(limit).execute();
  }
}

const SUGGEST_DOMAINS: readonly SuggestDomain[] = ["movie", "series", "album", "book-work", "audiobook-edition", "comic", "game"];

/**
 * SN105: links the library's own titles suggest for one item (a soundtrack album named after a
 * film, a book a series is named after). Suggestions only: nothing is stored until the operator
 * confirms one through the normal POST /relations route. Existing links are left out; no
 * external provider is asked.
 */
export async function suggestRelations(db: Db, ref: string) {
  if (!REF.test(ref))
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.unsupported_item_reference_d1c62c7469"), 400);
  const domain = ref.slice(0, ref.lastIndexOf(":")) as SuggestDomain;
  const id = ref.slice(ref.lastIndexOf(":") + 1);
  if (!SUGGEST_DOMAINS.includes(domain)) return { ref, suggestions: [] };
  const own = (await rawTitles(db, domain, null, [id], 1))[0];
  if (!own) return { ref, suggestions: [] };
  const core = titleCore(own.title);
  if (core.length < 3) return { ref, suggestions: [] };
  const existing = await db
    .selectFrom("media_relations")
    .select(["from_ref", "to_ref"])
    .where((eb) => eb.or([eb("from_ref", "=", ref), eb("to_ref", "=", ref)]))
    .execute();
  const linked = new Set(existing.map((row) => (row.from_ref === ref ? row.to_ref : row.from_ref)));
  const needle = `%${core.replace(/[%_\\]/g, "").split(" ")[0]}%`;
  const suggestions: { fromRef: string; toRef: string; kind: RelationKind; label: string; item: RelatedItem }[] = [];
  for (const other of SUGGEST_DOMAINS) {
    if (other === domain) continue;
    for (const row of await rawTitles(db, other, needle, null, 25)) {
      const otherRef = `${other}:${row.id}`;
      if (linked.has(otherRef) || titleCore(row.title) !== core) continue;
      const pair = suggestedKind({ domain, ref, title: own.title }, { domain: other, ref: otherRef, title: row.title });
      if (!pair) continue;
      const item = await describe(db, otherRef);
      if (!item) continue;
      const wording = RELATION_KINDS[pair.kind];
      suggestions.push({ ...pair, label: pair.fromRef === ref ? wording.forward : wording.inverse, item });
      if (suggestions.length >= 10) return { ref, suggestions };
    }
  }
  return { ref, suggestions };
}

/**
 * SN109: for a handful of search hits, the items they are linked to (at most `perRef` each), so a
 * result can say "+ book, soundtrack". Bounded and read-only; a removed other side is left out.
 */
export async function relatedForRefs(
  db: Db,
  refs: readonly string[],
  perRef = 3
): Promise<Map<string, RelatedItem[]>> {
  const wanted = [...new Set(refs.filter((ref) => REF.test(ref)))].slice(0, 24);
  const out = new Map<string, RelatedItem[]>();
  if (wanted.length === 0) return out;
  const rows = await db
    .selectFrom("media_relations")
    .select(["from_ref", "to_ref"])
    .where((eb) => eb.or([eb("from_ref", "in", wanted), eb("to_ref", "in", wanted)]))
    .orderBy("created_at")
    .limit(200)
    .execute();
  const described = new Map<string, RelatedItem | null>();
  for (const row of rows) {
    for (const [self, other] of [
      [row.from_ref, row.to_ref],
      [row.to_ref, row.from_ref],
    ] as const) {
      if (!wanted.includes(self)) continue;
      const list = out.get(self) ?? [];
      if (list.length >= perRef || list.some((item) => item.ref === other)) continue;
      if (!described.has(other)) described.set(other, await describe(db, other));
      const item = described.get(other);
      if (!item) continue;
      list.push(item);
      out.set(self, list);
    }
  }
  return out;
}
