import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import { MusicRepository, SeriesRepository } from "@mediarr/domain";
import type { MigrationPlan } from "@mediarr/migration";

/**
 * Owner decision 2026-12-16, rule for kept sources:
 * - an item nobody changed in Mediarr follows the donor's monitored flag;
 * - an item edited in Mediarr wins and never follows the donor again;
 * - an item the donor no longer lists is never removed. Since audit 2026-12-24 (series deleted in
 *   Sonarr stayed monitored, one with 8,133 episodes Mediarr would hunt after takeover): when a
 *   complete donor read no longer lists an item nobody edited in Mediarr, the item and its children
 *   (seasons and their episodes, albums) are unmonitored and named in Attention; files and rows
 *   stay. An item edited in Mediarr waits on the review list as before.
 *
 * The donor's last word per item is kept in `source_item_states` (the baseline). Mediarr's current
 * value equal to the baseline means nobody touched it here.
 */

export type FollowKind = "movie" | "series" | "season" | "artist" | "album";
const KINDS: readonly FollowKind[] = ["movie", "series", "season", "artist", "album"];
/** The kinds a removal is judged for as a whole; their seasons and albums go with them. */
const TOP_LEVEL_KINDS: readonly FollowKind[] = ["movie", "series", "artist"];

interface DonorItem {
  key: string;
  kind: FollowKind;
  title: string;
  monitored: boolean;
  alias?: { provider: string; namespace: string; value: string };
  /** season: the series alias plus its number */
  season?: { seriesTvdbId: string; number: number };
}

/** The donor items whose monitored flag a sync can follow, from a migration plan (every action). */
export function followableItems(plan: MigrationPlan): DonorItem[] {
  const items: DonorItem[] = [];
  for (const item of plan.items) {
    const p = item.payload as Record<string, unknown>;
    if (item.kind === "movie" && typeof p.tmdbId === "string") {
      items.push({ key: `movie:tmdb:${p.tmdbId}`, kind: "movie", title: item.name, monitored: p.monitored !== false,
        alias: { provider: "tmdb", namespace: "movie", value: p.tmdbId } });
    } else if (item.kind === "series" && typeof p.tvdbId === "string") {
      const tvdbId = p.tvdbId;
      items.push({ key: `series:tvdb:${tvdbId}`, kind: "series", title: item.name, monitored: p.monitored !== false,
        alias: { provider: "tvdb", namespace: "series", value: tvdbId } });
      for (const season of (p.seasons as { seasonNumber?: unknown; monitored?: unknown }[] | undefined) ?? []) {
        if (typeof season.seasonNumber !== "number") continue;
        items.push({ key: `season:tvdb:${tvdbId}:${season.seasonNumber}`, kind: "season",
          title: `${item.name} · S${String(season.seasonNumber).padStart(2, "0")}`, monitored: season.monitored !== false,
          season: { seriesTvdbId: tvdbId, number: season.seasonNumber } });
      }
    } else if (item.kind === "artist" && typeof p.musicbrainzId === "string") {
      items.push({ key: `artist:musicbrainz:${p.musicbrainzId}`, kind: "artist", title: item.name,
        monitored: p.monitored !== false, alias: { provider: "musicbrainz", namespace: "artist", value: p.musicbrainzId } });
      for (const album of (p.albums as { musicbrainzId?: unknown; title?: unknown; monitored?: unknown }[] | undefined) ?? []) {
        if (typeof album.musicbrainzId !== "string") continue;
        items.push({ key: `album:musicbrainz:${album.musicbrainzId}`, kind: "album",
          title: `${item.name} · ${typeof album.title === "string" ? album.title : "album"}`, monitored: album.monitored !== false,
          alias: { provider: "musicbrainz", namespace: "album", value: album.musicbrainzId } });
      }
    }
  }
  return items;
}

/** Mediarr's own row for a donor item: its reference and current monitored flag, or null. */
async function resolve(db: Db, item: DonorItem): Promise<{ ref: string; monitored: boolean } | null> {
  const identity = async (alias: { provider: string; namespace: string; value: string }) =>
    (await db.selectFrom("external_aliases").select("identity_id")
      .where("provider", "=", alias.provider).where("namespace", "=", alias.namespace)
      .where("value", "=", alias.value).executeTakeFirst())?.identity_id ?? null;
  if (item.kind === "season") {
    const series = await identity({ provider: "tvdb", namespace: "series", value: item.season!.seriesTvdbId });
    if (!series) return null;
    const row = await db.selectFrom("seasons").select("monitored")
      .where("series_identity_id", "=", series).where("season_number", "=", item.season!.number).executeTakeFirst();
    return row ? { ref: `season:${series}:${item.season!.number}`, monitored: row.monitored === 1 } : null;
  }
  const id = await identity(item.alias!);
  if (!id) return null;
  const table = ({ movie: "movies", series: "series", artist: "artists", album: "album_groups" } as const)[item.kind];
  const row = await db.selectFrom(table).select("monitored").where("identity_id", "=", id).executeTakeFirst();
  return row ? { ref: `${item.kind}:${id}`, monitored: row.monitored === 1 } : null;
}

/**
 * Set Mediarr's monitored flag for a resource reference written by `resolve`, through the same
 * repository paths the library uses (series and seasons bump slot monitoring; a season sets its
 * episodes the way a native season toggle does).
 */
export async function setMonitored(db: Db, ref: string, monitored: boolean): Promise<void> {
  const [kind, id, season] = ref.split(":");
  switch (kind) {
    case "movie":
      await db.updateTable("movies").set({ monitored: monitored ? 1 : 0, updated_at: nowIso() })
        .where("identity_id", "=", id!).execute();
      return;
    case "series":
      return new SeriesRepository(db).setSeriesMonitored(id!, monitored);
    case "season":
      await new SeriesRepository(db).setSeasonMonitored(id!, Number(season), monitored);
      return;
    case "artist":
      return new MusicRepository(db).setArtistMonitored(id!, monitored);
    case "album":
      return new MusicRepository(db).setAlbumMonitored(id!, monitored);
    default:
      throw new Error(`unknown source item reference ${ref}`);
  }
}

export interface FollowReport {
  followed: number;
  ownedNow: number;
  missingNow: number;
  returned: number;
  /** kinds whose removals were not judged this run, and why */
  heldKinds: string[];
  /** untouched items the donor no longer lists that were unmonitored this run */
  unmonitored: number;
  /** the first of them, for the report and Attention */
  unmonitoredItems: RemovedSourceItem[];
}

export interface RemovedSourceItem {
  itemKey: string;
  kind: FollowKind;
  title: string;
  resourceRef: string;
  /** seasons or albums unmonitored with it */
  children: number;
}

/** At most this many removed items are named in one report. */
const REMOVED_ITEMS_NAMED = 50;
/** The review value of an item unmonitored because a complete donor read no longer lists it. */
export const SOURCE_REMOVED_REVIEW = "source-removed";

/** A donor read that loses more than this share of a kind at once is treated as an incomplete read. */
const MAX_MISSING_SHARE = 0.2;

/**
 * Follow the donor's monitored flags for one kept source and note what it no longer lists.
 * Writes only `monitored` flags and the baseline rows; never deletes anything.
 */
export async function followSourceChanges(
  db: Db,
  source: { app: string; location: string },
  plan: MigrationPlan
): Promise<FollowReport> {
  const report: FollowReport = {
    followed: 0, ownedNow: 0, missingNow: 0, returned: 0, heldKinds: [], unmonitored: 0, unmonitoredItems: [],
  };
  const at = nowIso();
  const donor = followableItems(plan);
  const seen = new Set<string>();
  const existing = new Map(
    (await db.selectFrom("source_item_states").selectAll()
      .where("source_app", "=", source.app).where("source_location", "=", source.location).execute())
      .map((row) => [row.item_key, row])
  );
  for (const item of donor) {
    seen.add(item.key);
    const current = await resolve(db, item);
    if (!current) continue; // not (yet) in Mediarr: nothing to follow
    const donorValue = item.monitored ? 1 : 0;
    const state = existing.get(item.key);
    if (!state) {
      // First observation: a difference cannot be attributed, so Mediarr's value stands.
      const owned = (current.monitored ? 1 : 0) !== donorValue ? 1 : 0;
      await db.insertInto("source_item_states").values({
        source_app: source.app, source_location: source.location, item_key: item.key, kind: item.kind,
        resource_ref: current.ref, title: item.title, donor_monitored: donorValue, mediarr_owned: owned,
        missing_since: null, review: null, updated_at: at,
      }).execute();
      if (owned) report.ownedNow++;
      continue;
    }
    let owned = state.mediarr_owned === 1;
    const mediarrValue = current.monitored ? 1 : 0;
    if (!owned && mediarrValue !== state.donor_monitored) {
      owned = true; // edited in Mediarr since the last sync: Mediarr wins from now on
      report.ownedNow++;
    } else if (!owned && donorValue !== state.donor_monitored) {
      await setMonitored(db, current.ref, donorValue === 1);
      report.followed++;
    }
    if (state.missing_since) report.returned++;
    await db.updateTable("source_item_states")
      .set({ donor_monitored: donorValue, mediarr_owned: owned ? 1 : 0, resource_ref: current.ref, title: item.title,
        missing_since: null, review: null, updated_at: at })
      .where("source_app", "=", source.app).where("source_location", "=", source.location)
      .where("item_key", "=", item.key).execute();
  }

  // Removals: judged per kind, and only when this read of the donor looks complete for that kind.
  // A failed read never gets here (the plan throws first); a partial one is caught below.
  const listed = new Map<FollowKind, number>();
  for (const item of donor) listed.set(item.kind, (listed.get(item.kind) ?? 0) + 1);
  const complete = new Set<FollowKind>();
  for (const kind of KINDS) {
    const tracked = [...existing.values()].filter((row) => row.kind === kind);
    if (!tracked.length) continue;
    const unseen = tracked.filter((row) => !seen.has(row.item_key));
    if (!unseen.length) continue;
    const gone = unseen.filter((row) => !row.missing_since);
    const withheld = plan.unsupported.some((note) =>
      (note.area === kind || (kind === "season" && note.area === "series") || (kind === "album" && note.area === "artist")) &&
      /withheld/i.test(note.reason));
    if (withheld || (gone.length > 5 && gone.length / tracked.length > MAX_MISSING_SHARE)) {
      if (gone.length) report.heldKinds.push(`${kind}: ${gone.length} of ${tracked.length} missing at once; not marked`);
      continue;
    }
    for (const row of gone) {
      await db.updateTable("source_item_states").set({ missing_since: at, updated_at: at })
        .where("source_app", "=", source.app).where("source_location", "=", source.location)
        .where("item_key", "=", row.item_key).execute();
      report.missingNow++;
    }
    // An empty listing of a kind is never proof of a removal (a 404 reads as an empty library).
    if ((listed.get(kind) ?? 0) > 0) complete.add(kind);
  }
  await unmonitorRemovedItems(db, source, seen, complete, report, at);
  return report;
}

/** Mediarr's current monitored flag for a `resolve` reference, or null when the row is gone. */
async function currentMonitored(db: Db, ref: string): Promise<boolean | null> {
  const [kind, id, season] = ref.split(":");
  if (!id) return null;
  const row =
    kind === "season"
      ? await db.selectFrom("seasons").select("monitored")
          .where("series_identity_id", "=", id).where("season_number", "=", Number(season)).executeTakeFirst()
      : kind === "movie" || kind === "series" || kind === "artist" || kind === "album"
        ? await db.selectFrom(({ movie: "movies", series: "series", artist: "artists", album: "album_groups" } as const)[kind])
            .select("monitored").where("identity_id", "=", id).executeTakeFirst()
        : undefined;
  return row ? row.monitored === 1 : null;
}

/**
 * Unmonitor what a complete donor read no longer lists, for top-level items (movie, series,
 * artist) nobody edited in Mediarr: the item itself and its children (a series' seasons with their
 * episodes, an artist's albums), except a child that was edited in Mediarr or is still listed. A
 * season or album that disappears on its own (its parent still listed, or kept for review) is not
 * proof the media is gone and stays on the review list. The state row records the donor's last
 * word as "not monitored", so an item the donor lists again follows the donor again. Nothing is
 * deleted.
 */
async function unmonitorRemovedItems(
  db: Db,
  source: { app: string; location: string },
  seen: ReadonlySet<string>,
  complete: ReadonlySet<FollowKind>,
  report: FollowReport,
  at: string
): Promise<void> {
  if (!complete.size) return;
  const states = await db.selectFrom("source_item_states").selectAll()
    .where("source_app", "=", source.app).where("source_location", "=", source.location).execute();
  const byRef = new Map(states.map((row) => [row.resource_ref, row]));
  const settled = new Set<string>();
  const settle = (itemKey: string) =>
    db.updateTable("source_item_states")
      .set((eb) => ({
        review: SOURCE_REMOVED_REVIEW, donor_monitored: 0, updated_at: at,
        missing_since: eb.fn.coalesce("missing_since", eb.val(at)),
      }))
      .where("source_app", "=", source.app).where("source_location", "=", source.location)
      .where("item_key", "=", itemKey).execute();
  /** A child is left alone when it was edited in Mediarr (owned) or the donor still lists it. */
  const childFree = (ref: string) => {
    const state = byRef.get(ref);
    return !state || (state.mediarr_owned !== 1 && !seen.has(state.item_key));
  };
  for (const kind of TOP_LEVEL_KINDS) {
    if (!complete.has(kind)) continue;
    for (const row of states) {
      // only what this read does not list and that is marked missing (now or earlier) without a review
      if (row.kind !== kind || seen.has(row.item_key) || !row.missing_since) continue;
      if (row.review !== null || settled.has(row.item_key)) continue;
      if (row.mediarr_owned === 1) continue; // edited in Mediarr: it waits on the review list
      const current = await currentMonitored(db, row.resource_ref);
      if (current === null) continue;
      if ((current ? 1 : 0) !== row.donor_monitored) {
        // edited in Mediarr since the last sync: Mediarr's own from now on, left for the review
        await db.updateTable("source_item_states").set({ mediarr_owned: 1, updated_at: at })
          .where("source_app", "=", source.app).where("source_location", "=", source.location)
          .where("item_key", "=", row.item_key).execute();
        report.ownedNow++;
        continue;
      }
      let children = 0;
      const [refKind, id] = row.resource_ref.split(":");
      if (refKind === "series") {
        // every season number with a season row or episodes, so no episode stays monitored
        const numbers = new Set([
          ...(await db.selectFrom("seasons").select("season_number").where("series_identity_id", "=", id!).execute()),
          ...(await db.selectFrom("episodes").select("season_number").distinct().where("series_identity_id", "=", id!).execute()),
        ].map((season) => season.season_number));
        for (const number of [...numbers].sort((a, b) => a - b)) {
          const ref = `season:${id}:${number}`;
          if (!childFree(ref)) continue;
          await setMonitored(db, ref, false);
          const state = byRef.get(ref);
          if (state) {
            await settle(state.item_key);
            settled.add(state.item_key);
          }
          children++;
        }
      } else if (refKind === "artist") {
        for (const album of await db.selectFrom("album_groups").select("identity_id")
          .where("artist_identity_id", "=", id!).execute()) {
          const ref = `album:${album.identity_id}`;
          if (!childFree(ref)) continue;
          await setMonitored(db, ref, false);
          const state = byRef.get(ref);
          if (state) {
            await settle(state.item_key);
            settled.add(state.item_key);
          }
          children++;
        }
      }
      await setMonitored(db, row.resource_ref, false);
      await settle(row.item_key);
      settled.add(row.item_key);
      report.unmonitored++;
      if (report.unmonitoredItems.length < REMOVED_ITEMS_NAMED)
        report.unmonitoredItems.push({
          itemKey: row.item_key, kind: row.kind as FollowKind, title: row.title, resourceRef: row.resource_ref, children,
        });
    }
  }
}

export interface MissingSourceItem {
  sourceApp: string;
  sourceLocation: string;
  itemKey: string;
  kind: FollowKind;
  resourceRef: string;
  title: string;
  missingSince: string;
}

/** Items a kept source no longer lists that still wait for a review, oldest first. */
export async function listMissingSourceItems(db: Db, limit = 500): Promise<MissingSourceItem[]> {
  const rows = await db.selectFrom("source_item_states").selectAll()
    .where("missing_since", "is not", null).where("review", "is", null)
    .orderBy("missing_since").orderBy("title").limit(limit).execute();
  return rows.map((row) => ({
    sourceApp: row.source_app, sourceLocation: row.source_location, itemKey: row.item_key,
    kind: row.kind as FollowKind, resourceRef: row.resource_ref, title: row.title, missingSince: row.missing_since!,
  }));
}

/** An admin's review of a missing item: keep it as it is, or stop monitoring it. Nothing is deleted. */
export async function reviewMissingSourceItem(
  db: Db,
  input: { sourceApp: string; sourceLocation: string; itemKey: string; decision: "keep" | "unmonitor" }
): Promise<void> {
  const claimed = await db.updateTable("source_item_states")
    .set({ review: input.decision === "keep" ? "kept" : "unmonitored", updated_at: nowIso() })
    .where("source_app", "=", input.sourceApp).where("source_location", "=", input.sourceLocation)
    .where("item_key", "=", input.itemKey).where("missing_since", "is not", null).where("review", "is", null)
    .returning("resource_ref").executeTakeFirst();
  if (!claimed) throw new AppError(ErrorCode.CONFLICT, "This item is no longer waiting for a review.", 409);
  // The review is claimed first, so a double click never unmonitors twice; the flag follows.
  if (input.decision === "unmonitor") await setMonitored(db, claimed.resource_ref, false);
}
