import type { Db } from "@mediarr/database";
import type { ArrSnapshot } from "./arr.js";

/**
 * Lidarr and Mylar usually look after folders Mediarr has already scanned. The scan knows the
 * artists, albums, tracks and comics from their files, but not their MusicBrainz or ComicVine ids,
 * so an import that only compares ids would add the whole library a second time. The evidence used
 * here is the file itself: the same path below both apps' library folders. Names are never enough.
 */

export interface AlbumMatch {
  albumId: string;
  /** the edition that holds most of the shared files; missing tracks are added to it */
  editionId: string;
  /** Lidarr track id → the track in the library that holds the same file */
  tracks: Map<number, string>;
  /** Lidarr track ids the library has no track for */
  missing: Set<number>;
}

export interface LidarrLibraryMatch {
  /** Lidarr artist id → the artist in the library that holds its files */
  artists: Map<number, { artistId: string; sharedFiles: number }>;
  /** Lidarr album id → the album in the library that holds its files */
  albums: Map<number, AlbumMatch>;
  /** Lidarr artists whose name is already in the library without one shared file: a person decides */
  unclear: Set<number>;
}

/** Lidarr counts `absoluteTrackNumber` within one disc; `trackNumber` can be "A1" on vinyl. */
export function lidarrTrackPosition(track: Record<string, unknown>): { disc: number; track: number } {
  return {
    disc: num(track.mediumNumber) ?? 1,
    track: num(track.absoluteTrackNumber) ?? (Number.parseInt(String(track.trackNumber ?? "0"), 10) || 0),
  };
}

export async function matchLidarrLibrary(db: Db, snapshot: ArrSnapshot): Promise<LidarrLibraryMatch> {
  const match: LidarrLibraryMatch = { artists: new Map(), albums: new Map(), unclear: new Set() };
  const files = snapshot.trackFilesByArtistId;
  if (snapshot.source.app !== "lidarr" || !files) return match;

  const localRoots = (
    await db.selectFrom("root_folders").select("path").where("domain", "=", "music").execute()
  ).map((row) => row.path);
  const albums = await db
    .selectFrom("album_groups")
    .select(["identity_id", "artist_identity_id", "title"])
    .orderBy("identity_id")
    .execute();
  const rows = await db
    .selectFrom("tracks")
    .innerJoin("album_editions", "album_editions.id", "tracks.album_edition_id")
    .innerJoin("album_groups", "album_groups.identity_id", "album_editions.album_group_identity_id")
    .leftJoin("track_file_mappings", "track_file_mappings.track_id", "tracks.id")
    .leftJoin("file_assets", "file_assets.id", "track_file_mappings.file_asset_id")
    .select([
      "tracks.id as trackId",
      "tracks.disc_number as disc",
      "tracks.track_number as track",
      "tracks.title as title",
      "album_editions.id as editionId",
      "album_editions.is_default as isDefault",
      "album_groups.identity_id as albumId",
      "album_groups.artist_identity_id as artistId",
      "file_assets.path as path",
    ])
    .orderBy("tracks.id")
    .execute();
  const aliases = await db
    .selectFrom("external_aliases")
    .select(["identity_id", "namespace", "value"])
    .where("provider", "=", "musicbrainz")
    .where("namespace", "in", ["artist", "album"])
    .execute();
  const linked = new Set(aliases.map((alias) => alias.identity_id));
  const holder = (namespace: string, value: unknown): string | undefined =>
    aliases.find((alias) => alias.namespace === namespace && alias.value === value)?.identity_id;
  const knownAlbumIds = new Set(aliases.filter((a) => a.namespace === "album").map((a) => a.value));

  type LocalTrack = (typeof rows)[number];
  const byPath = uniqueByRelativePath(rows, (row) => row.path, localRoots);
  const byAlbum = groupBy(rows, (row) => row.albumId);

  // One file, one vote: which local artist and album hold the files of a Lidarr artist and album.
  const donorRoots = snapshot.rootFolders.map((root) => root.path);
  const donorFiles = [...files].flatMap(([artistId, list]) =>
    list.map((file) => ({ artistId, id: num(file.id), albumId: num(file.albumId), path: str(file.path) }))
  );
  const donorByPath = uniqueByRelativePath(donorFiles, (file) => file.path, donorRoots);
  const localByFileId = new Map<number, LocalTrack[]>();
  const artistVotes = new Votes<number, string>();
  const albumVotes = new Votes<number, string>();
  for (const [relative, [file]] of donorByPath) {
    const local = byPath.get(relative);
    if (!file || !local) continue;
    if (file.id != null) localByFileId.set(file.id, local);
    for (const artistId of new Set(local.map((row) => row.artistId))) artistVotes.add(file.artistId, artistId);
    if (file.albumId != null)
      for (const albumId of new Set(local.map((row) => row.albumId))) albumVotes.add(file.albumId, albumId);
  }

  const localNames = await db.selectFrom("artists").select(["identity_id", "name"]).execute();
  const artistById = new Map<number, string>();
  for (const artist of snapshot.artists) {
    const id = num(artist.id);
    const mbid = str(artist.foreignArtistId);
    if (id == null || !mbid) continue;
    const known = holder("artist", mbid);
    if (known) {
      artistById.set(id, known);
      continue;
    }
    const pair = artistVotes.mutual(id);
    if (pair && !linked.has(pair.local)) {
      match.artists.set(id, { artistId: pair.local, sharedFiles: pair.count });
      artistById.set(id, pair.local);
    }
  }
  const claimed = new Set([...linked, ...[...match.artists.values()].map((entry) => entry.artistId)]);
  for (const artist of snapshot.artists) {
    const id = num(artist.id);
    if (id == null || artistById.has(id) || artistVotes.has(id)) continue;
    const name = plainName(artist.artistName ?? artist.name);
    if (name && localNames.some((row) => !claimed.has(row.identity_id) && plainName(row.name) === name))
      match.unclear.add(id);
  }

  const localAlbums = new Map(albums.map((album) => [album.identity_id, album]));
  const matchedAlbums = new Set<string>();
  const accept = (donorAlbumId: number, albumId: string): void => {
    const tracks = byAlbum.get(albumId) ?? [];
    matchedAlbums.add(albumId);
    match.albums.set(
      donorAlbumId,
      matchTracks(albumId, tracks, snapshot.tracksByAlbumId.get(donorAlbumId) ?? [], localByFileId)
    );
  };
  for (const [artistId, donorAlbums] of snapshot.albumsByArtistId) {
    if (match.unclear.has(artistId)) continue;
    for (const album of donorAlbums) {
      const id = num(album.id);
      const mbid = str(album.foreignAlbumId);
      if (id == null || !mbid || knownAlbumIds.has(mbid)) continue;
      const pair = albumVotes.mutual(id);
      if (pair && !linked.has(pair.local) && byAlbum.has(pair.local)) accept(id, pair.local);
    }
  }
  // An album neither app shares a file of: only an exact title that is unique on both sides, within
  // one and the same artist, is the same album. Otherwise it is added as a new, missing album.
  for (const [artistId, donorAlbums] of snapshot.albumsByArtistId) {
    const local = artistById.get(artistId);
    if (!local) continue;
    const own = groupBy(
      albums.filter((album) => album.artist_identity_id === local),
      (album) => plainName(album.title)
    );
    const titles = groupBy(donorAlbums, (album) => plainName(album.title));
    for (const [title, [album, second]] of titles) {
      const id = num(album?.id);
      const mbid = str(album?.foreignAlbumId);
      const [target, other] = own.get(title) ?? [];
      if (!title || second || other || !target || id == null || !mbid) continue;
      if (match.albums.has(id) || knownAlbumIds.has(mbid) || albumVotes.has(id)) continue;
      if (linked.has(target.identity_id) || matchedAlbums.has(target.identity_id)) continue;
      if (albumVotes.hasLocal(target.identity_id) || !byAlbum.has(target.identity_id)) continue;
      if (localAlbums.has(target.identity_id)) accept(id, target.identity_id);
    }
  }
  return match;
}

function matchTracks(
  albumId: string,
  local: { trackId: string; editionId: string; isDefault: number; disc: number; track: number; title: string; path: string | null }[],
  donor: Record<string, unknown>[],
  localByFileId: Map<number, { trackId: string; albumId: string }[]>
): AlbumMatch {
  const perFile = groupBy(donor.filter((track) => num(track.trackFileId)), (track) => num(track.trackFileId)!);
  const tracks = new Map<number, string>();
  const present = new Set<number>();
  for (const [fileId, carried] of perFile) {
    const held = (localByFileId.get(fileId) ?? []).filter((row) => row.albumId === albumId);
    if (!held.length) continue;
    for (const track of carried) present.add(num(track.id)!);
    if (held.length === 1 && carried.length === 1) tracks.set(num(carried[0]!.id)!, held[0]!.trackId);
  }
  // The edition most of the files are in; with none, the default edition.
  const taken = new Set(tracks.values());
  const editions = [...groupBy(local, (row) => row.editionId)].map(([id, rows]) => ({
    id,
    rows,
    weight: rows.filter((row) => taken.has(row.trackId)).length,
    isDefault: rows[0]!.isDefault === 1,
  }));
  editions.sort(
    (a, b) => b.weight - a.weight || Number(b.isDefault) - Number(a.isDefault) || (a.id < b.id ? -1 : 1)
  );
  const edition = editions[0]!;
  const byPosition = new Map(edition.rows.map((row) => [`${row.disc}:${row.track}`, row]));
  const freeTitles = new Set(local.filter((row) => !taken.has(row.trackId)).map((row) => plainName(row.title)));
  const missing = new Set<number>();
  for (const track of donor) {
    const id = num(track.id);
    if (id == null || present.has(id)) continue;
    const position = lidarrTrackPosition(track);
    const key = `${position.disc}:${position.track}`;
    const title = plainName(track.title);
    const there = byPosition.get(key);
    if (there && !taken.has(there.trackId) && title && plainName(there.title) === title) {
      tracks.set(id, there.trackId);
      taken.add(there.trackId);
    } else if (!there && position.track > 0 && !(title && freeTitles.has(title))) {
      missing.add(id);
      byPosition.set(key, { ...edition.rows[0]!, trackId: `new:${id}`, disc: position.disc, track: position.track });
      taken.add(`new:${id}`);
    }
  }
  return { albumId, editionId: edition.id, tracks, missing };
}

export interface ComicFolderMatch {
  /** the series that keeps its identity and gets the ComicVine volume */
  seriesId: string;
  /** other series the scan made of files in the same folder; their issues move over */
  others: string[];
}

/**
 * Mylar keeps one volume per folder. A series whose files are all in that folder is that volume;
 * the scan can have split one folder over several spellings of its name. Folder names are compared
 * by their last part, and only when that name is unique in both apps.
 */
export async function matchComicFolders(
  db: Db,
  donor: readonly { comicVineId: string; name: string; folder?: string | null }[]
): Promise<Map<string, ComicFolderMatch>> {
  const result = new Map<string, ComicFolderMatch>();
  if (!donor.some((series) => series.folder)) return result;
  const rows = await db
    .selectFrom("comic_issues")
    .innerJoin("file_assets", "file_assets.id", "comic_issues.file_asset_id")
    .innerJoin("comic_series", "comic_series.identity_id", "comic_issues.series_identity_id")
    .select(["comic_issues.series_identity_id as seriesId", "comic_series.title as title", "file_assets.path as path"])
    .execute();
  const linked = new Set(
    (
      await db
        .selectFrom("external_aliases")
        .select("identity_id")
        .where("provider", "=", "comicvine")
        .where("namespace", "in", ["comic", "comic-series"])
        .execute()
    ).map((row) => row.identity_id)
  );
  const folders = groupBy(rows, (row) => slashes(row.path).replace(/\/[^/]*$/, ""));
  const byName = groupBy([...folders.keys()], leaf);
  const foldersOfSeries = new Map<string, Set<string>>();
  for (const [folder, issues] of folders)
    for (const issue of issues) {
      const set = foldersOfSeries.get(issue.seriesId) ?? new Set<string>();
      set.add(folder);
      foldersOfSeries.set(issue.seriesId, set);
    }
  for (const [name, [series, second]] of groupBy(donor.filter((entry) => entry.folder), (entry) => leaf(entry.folder!))) {
    const [folder, other] = byName.get(name) ?? [];
    if (!name || !series || second || !folder || other) continue;
    const sameName = (issues: { title: string }[]) => Number(plainName(issues[0]!.title) === plainName(series.name));
    const candidates = [...groupBy(folders.get(folder)!, (issue) => issue.seriesId)]
      .filter(([id]) => !linked.has(id) && foldersOfSeries.get(id)!.size === 1)
      // most files first; between equals the spelling Mylar uses
      .sort(([a, x], [b, y]) => y.length - x.length || sameName(y) - sameName(x) || (a < b ? -1 : 1))
      .map(([id]) => id);
    const [seriesId, ...others] = candidates;
    if (seriesId) result.set(series.comicVineId, { seriesId, others });
  }
  return result;
}

/** A name without accents, punctuation, spacing and case, for comparing within one known owner. */
export function plainName(value: unknown): string {
  return typeof value === "string"
    ? value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "")
    : "";
}

// -- helpers -----------------------------------------------------------------

/** Two-way counts; `mutual` answers only when each side is more than half of the other's files. */
class Votes<Donor, Local> {
  readonly #donor = new Map<Donor, Map<Local, number>>();
  readonly #local = new Map<Local, Map<Donor, number>>();
  add(donor: Donor, local: Local): void {
    bump(this.#donor, donor, local);
    bump(this.#local, local, donor);
  }
  has(donor: Donor): boolean {
    return this.#donor.has(donor);
  }
  hasLocal(local: Local): boolean {
    return this.#local.has(local);
  }
  mutual(donor: Donor): { local: Local; count: number } | null {
    const best = majority(this.#donor.get(donor));
    if (!best) return null;
    return majority(this.#local.get(best.key))?.key === donor ? { local: best.key, count: best.count } : null;
  }
}

function bump<A, B>(votes: Map<A, Map<B, number>>, a: A, b: B): void {
  const counts = votes.get(a) ?? new Map<B, number>();
  counts.set(b, (counts.get(b) ?? 0) + 1);
  votes.set(a, counts);
}

function majority<K>(counts: Map<K, number> | undefined): { key: K; count: number } | null {
  if (!counts) return null;
  let total = 0;
  for (const count of counts.values()) total += count;
  for (const [key, count] of counts) if (count * 2 > total) return { key, count };
  return null;
}

/** Items per path below their library folder; a path two different files share says nothing. */
function uniqueByRelativePath<T>(
  items: readonly T[],
  pathOf: (item: T) => string | null,
  roots: readonly string[]
): Map<string, T[]> {
  const prefixes = roots
    .map((root) => `${slashes(root).replace(/\/+$/, "")}/`)
    .sort((a, b) => b.length - a.length);
  const found = new Map<string, { path: string; items: T[] }>();
  const shared = new Set<string>();
  for (const item of items) {
    const full = pathOf(item);
    if (!full) continue;
    const path = slashes(full);
    const prefix = prefixes.find((root) => path.startsWith(root));
    if (!prefix) continue;
    const relative = path.slice(prefix.length);
    const entry = found.get(relative);
    if (!entry) found.set(relative, { path, items: [item] });
    else if (entry.path === path) entry.items.push(item);
    else shared.add(relative);
  }
  return new Map([...found].filter(([key]) => !shared.has(key)).map(([key, entry]) => [key, entry.items]));
}

function groupBy<T, K>(items: Iterable<T>, keyOf: (item: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const list = groups.get(key);
    if (list) list.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

function slashes(value: string): string {
  return value.replace(/\\/g, "/").normalize("NFC");
}

function leaf(folder: string): string {
  return slashes(folder).replace(/\/+$/, "").split("/").at(-1) ?? "";
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}
