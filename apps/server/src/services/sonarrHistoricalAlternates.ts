import path from "node:path";
import type { Db } from "@mediarr/database";
import type { ArrConnection, DonorFile, DonorFileSnapshot, StatResult } from "@mediarr/migration";
import type { HttpRequester } from "@mediarr/networking";
import { hasOtherFileOwner, sonarrEpisodeTitleKey } from "./sonarrReviewedLinks.js";

export type SonarrImportWitness = { seriesId: number; episodeId: number };
type Entry = { file: DonorFile; local: string };
type NativeHistory = {
  eventType?: unknown;
  seriesId?: unknown;
  episodeId?: unknown;
  date?: unknown;
  data?: { importedPath?: unknown };
};

/** Optional exact historical evidence. An unavailable or oversized history leaves its paths held. */
export async function readSonarrHistoricalImports(
  http: HttpRequester, source: ArrConnection, snapshot: DonorFileSnapshot, signal?: AbortSignal,
): Promise<ReadonlyMap<string, SonarrImportWitness>> {
  const evidence = new Map<string, SonarrImportWitness>();
  if (source.app !== "sonarr" || snapshot.source.app !== "sonarr") return evidence;
  const eligible = Map.groupBy(snapshot.files.filter(file => file.sonarrSeriesId &&
    file.sonarrEpisodeLinks?.length === 0), file => file.sonarrSeriesId!);
  if (eligible.size > 16) return evidence;
  await Promise.all([...eligible].map(async ([seriesId, files]) => {
    const timeout = AbortSignal.timeout(6_000);
    try {
      const response = await http.request(source.url.replace(/\/+$/, "") + `/api/v3/history/series?seriesId=${seriesId}`, {
        headers: { "x-api-key": source.apiKey, accept: "application/json" },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        maxResponseBytes: 8 * 1024 * 1024,
      });
      const data: unknown = response.json();
      if (!Array.isArray(data) || data.length > 5_000) return;
      const exactImports = Map.groupBy((data as NativeHistory[]).filter(row => row &&
        row.eventType === "downloadFolderImported" && typeof row.data?.importedPath === "string"),
        row => row.data!.importedPath as string);
      for (const { donorPath } of files) {
        const [witness, conflict] = exactImports.get(donorPath) ?? [];
        if (witness && !conflict && witness.seriesId === seriesId && Number.isSafeInteger(witness.episodeId) &&
            Number(witness.episodeId) > 0 && typeof witness.date === "string" && Number.isFinite(Date.parse(witness.date)))
          evidence.set(donorPath, { seriesId, episodeId: Number(witness.episodeId) });
      }
    } catch {
      // Source history is optional for standard reconciliation. Keep every uncertain row held.
      signal?.throwIfAborted();
    }
  }));
  signal?.throwIfAborted();
  return evidence;
}

/** Classify an already-linked old file, without making changes or assigning absent donor pointers. */
export async function retainedSonarrHistoricalAlternates(
  db: Db,
  entries: Entry[],
  retained: ReadonlySet<string>,
  unassigned: ReadonlySet<string>,
  physical: ReadonlyMap<string, StatResult | null>,
  history: ReadonlyMap<string, SonarrImportWitness>,
): Promise<Map<string, string>> {
  const confirmed = new Map<string, string>();
  if (!history.size) return confirmed;
  const byPath = Map.groupBy(entries, entry => entry.local);
  const currentOwner = Map.groupBy(entries.flatMap(entry => (entry.file.sonarrEpisodeLinks ?? [])
    .filter(episode => episode.sonarrEpisodeId).map(episode => ({ entry, episode }))),
    row => `${row.entry.file.sonarrSeriesId}:${row.episode.sonarrEpisodeId}`);
  for (const { file, local } of entries) {
    const witness = history.get(file.donorPath);
    if (!witness || !unassigned.has(local) || file.sonarrSeriesId !== witness.seriesId || file.sonarrEpisodeLinks?.length !== 0 ||
        !file.sonarrFileId || byPath.get(local)?.length !== 1) continue;
    const [current, competing] = currentOwner.get(`${witness.seriesId}:${witness.episodeId}`) ?? [];
    const active = current?.entry;
    const episode = current?.episode;
    if (!active || !episode || competing || !active.file.sonarrFileId || active.file.sonarrFileId === file.sonarrFileId ||
        file.externalId !== active.file.externalId || active.local === local || !retained.has(active.local) ||
        active.file.sonarrEpisodeLinks?.length !== 1 || byPath.get(active.local)?.length !== 1) continue;
    const title = sonarrEpisodeTitleKey(episode.title);
    const [seriesName, coordinate, ...parts] = path.posix.basename(file.donorPath).split(" - ");
    const expectedCoordinate = `S${String(episode.season).padStart(2, "0")}E${String(episode.episode).padStart(2, "0")}`;
    if (!title || /^(?:(?:episode|aflevering)\d+|tba|tbd|unknown)$/.test(title) || !seriesName ||
        sonarrEpisodeTitleKey(seriesName) !== sonarrEpisodeTitleKey(file.itemTitle) || coordinate !== expectedCoordinate ||
        parts.length < 2 || sonarrEpisodeTitleKey(parts.slice(0, -1).join(" - ")) !== title ||
        !episode.tvdbId || !episode.airDate || !/^\d{4}-\d{2}-\d{2}$/.test(episode.airDate)) continue;

    const oldDisk = physical.get(local), activeDisk = physical.get(active.local);
    if (!oldDisk || !activeDisk || !oldDisk.deviceId || !oldDisk.inode || !activeDisk.deviceId || !activeDisk.inode ||
        !oldDisk.mtime || !activeDisk.mtime || oldDisk.sizeBytes <= 0 || activeDisk.sizeBytes <= 0 ||
        oldDisk.sizeBytes !== file.sizeBytes || activeDisk.sizeBytes !== active.file.sizeBytes ||
        oldDisk.sizeBytes === activeDisk.sizeBytes ||
        (oldDisk.deviceId === activeDisk.deviceId && oldDisk.inode === activeDisk.inode)) continue;
    const assets = await db.selectFrom("file_assets").select(["id", "path", "size_bytes", "device_id", "inode", "mtime"])
      .where("path", "in", [local, active.local]).where("missing_since", "is", null).where("post_processing_until", "is", null).execute();
    const oldAsset = assets.find(row => row.path === local), activeAsset = assets.find(row => row.path === active.local);
    if (!oldAsset || !activeAsset || assets.length !== 2 || oldAsset.id === activeAsset.id ||
        assets.some(asset => {
          const evidence = asset.path === local ? oldDisk : activeDisk;
          return Number(asset.size_bytes) !== evidence.sizeBytes || asset.device_id !== evidence.deviceId ||
            asset.inode !== evidence.inode || asset.mtime !== evidence.mtime;
        })) continue;

    const ids = [oldAsset.id, activeAsset.id];
    const [links, representation, movie, movieRepresentation] = await Promise.all([
      db.selectFrom("episode_file_mappings as m").innerJoin("episodes as e", "e.identity_id", "m.episode_identity_id")
        .select(["m.file_asset_id", "e.identity_id", "e.series_identity_id", "e.title", "e.air_date"])
        .where("m.file_asset_id", "in", ids).execute(),
      db.selectFrom("episode_representation_files").select("file_asset_id").where("file_asset_id", "in", ids).executeTakeFirst(),
      db.selectFrom("movie_edition_files").select("file_asset_id").where("file_asset_id", "in", ids).executeTakeFirst(),
      db.selectFrom("movie_representation_files").select("file_asset_id").where("file_asset_id", "in", ids).executeTakeFirst(),
    ]);
    const [first, second] = links;
    if (!first || !second || links.length !== 2 || first.file_asset_id === second.file_asset_id ||
        first.identity_id !== second.identity_id || representation || movie || movieRepresentation ||
        sonarrEpisodeTitleKey(first.title) !== title || first.air_date?.slice(0, 10) !== episode.airDate ||
        await hasOtherFileOwner(db, oldAsset.id, first.series_identity_id) ||
        await hasOtherFileOwner(db, activeAsset.id, first.series_identity_id)) continue;
    const unique = await db.selectFrom("episodes").select("title").where("series_identity_id", "=", first.series_identity_id)
      .where("air_date", "like", `${episode.airDate}%`).execute();
    const order = await db.selectFrom("series_episode_order_selections").select("series_identity_id")
      .where("series_identity_id", "=", first.series_identity_id).executeTakeFirst();
    if (!order && unique.filter(row => sonarrEpisodeTitleKey(row.title) === title).length === 1)
      confirmed.set(local, active.local);
  }
  return confirmed;
}
