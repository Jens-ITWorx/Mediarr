import path from "node:path";
import { sql, type Db } from "@mediarr/database";
import { ACTIVE_GRAB_STATUSES, type DownloadRowUpgrade } from "@mediarr/contracts/list-responses";
import { classifyQuality, parseRelease, qualityRank, type QualityName } from "@mediarr/release-engine";
import { isAdultRef } from "./adultScope.js";

export interface GrabUpgradeSource {
  id: string;
  status: string;
  release_title: string;
  resource_ref: string | null;
  representation_slot_id: string | null;
}

interface PresentFile {
  key: string;
  path: string;
  import_quality: string | null;
}

const ACTIVE = new Set<string>(ACTIVE_GRAB_STATUSES);

/** A recorded or filename-derived ladder quality; "Unknown" and unreadable values become null. */
function knownQuality(value: string | null): QualityName | null {
  if (!value || value === "Unknown") return null;
  return qualityRank(value as QualityName) >= 0 ? (value as QualityName) : null;
}

/** The import-recorded quality, else the quality the file name states (the same evidence Wanted uses). */
function fileQuality(file: PresentFile): QualityName | null {
  return (
    knownQuality(file.import_quality) ??
    knownQuality(classifyQuality(parseRelease(path.basename(file.path.replace(/\\/g, "/"))).quality))
  );
}

/**
 * OP035 — "Upgrade: WEBDL-720p → Bluray-1080p" for an active grab whose target already has a
 * present file. Only ACTIVE grabs qualify: once a grab is imported the current file IS the grab, so
 * the "from" side can no longer be known and nothing is claimed. Per domain:
 * - movie / episode: the present files of the grab's own representation slot (or, for a legacy grab
 *   without a slot, every present file of the movie's chosen edition / the episode); the best known
 *   ladder quality is the "from", the release title's parsed quality the "to"; unknown → null;
 * - comic issue: a present registered file makes it a replacement, but comics have no quality
 *   ladder, so both sides are null (shown as "onbekend");
 * - all other domains (albums, books, audiobooks, season packs, private refs): a present file does
 *   not prove the grab replaces it (missing tracks, a new format, an alternative copy), so no field.
 * One bounded query per domain for the page, never one per row.
 */
export async function grabUpgradeQualities(db: Db, grabs: readonly GrabUpgradeSource[]): Promise<Map<string, DownloadRowUpgrade>> {
  const out = new Map<string, DownloadRowUpgrade>();
  const active = grabs.filter((g) => ACTIVE.has(g.status) && g.resource_ref && !isAdultRef(g.resource_ref));
  const ids = (prefix: string) => [
    ...new Set(active.filter((g) => g.resource_ref!.startsWith(prefix)).map((g) => g.resource_ref!.slice(prefix.length))),
  ];
  const movieIds = ids("movie:");
  const episodeIds = ids("episode:");
  const comicIds = ids("comic-issue:");
  // key = `<item id>` (legacy, all files) and `<item id>|<representation id>` (slot-scoped)
  const files = new Map<string, PresentFile[]>();
  const add = (file: PresentFile, itemId: string, representationId: string | null) => {
    for (const key of representationId ? [itemId, `${itemId}|${representationId}`] : [itemId]) {
      const list = files.get(key) ?? [];
      list.push(file);
      files.set(key, list);
    }
  };
  if (movieIds.length) {
    // the movie's chosen edition, exactly as Wanted evaluates it
    const chosenEdition = sql<boolean>`e.id = (select chosen.id from movie_editions chosen where chosen.movie_identity_id = e.movie_identity_id order by chosen.is_default desc, chosen.id limit 1)`;
    const repRows = await db
      .selectFrom("movie_representations as r")
      .innerJoin("movie_editions as e", "e.id", "r.edition_id")
      .innerJoin("movie_representation_files as mf", "mf.representation_id", "r.id")
      .innerJoin("file_assets as f", "f.id", "mf.file_asset_id")
      .select(["e.movie_identity_id as item_id", "r.id as representation_id", "f.id as file_id", "f.path", "f.import_quality"])
      .where("e.movie_identity_id", "in", movieIds)
      .where("f.missing_since", "is", null)
      .where(chosenEdition)
      .execute();
    for (const row of repRows) add({ key: row.file_id, path: row.path, import_quality: row.import_quality }, row.item_id, row.representation_id);
    const editionRows = await db
      .selectFrom("movie_editions as e")
      .innerJoin("movie_edition_files as mf", "mf.edition_id", "e.id")
      .innerJoin("file_assets as f", "f.id", "mf.file_asset_id")
      .select(["e.movie_identity_id as item_id", "f.id as file_id", "f.path", "f.import_quality"])
      .where("e.movie_identity_id", "in", movieIds)
      .where("f.missing_since", "is", null)
      .where(chosenEdition)
      .execute();
    for (const row of editionRows) add({ key: row.file_id, path: row.path, import_quality: row.import_quality }, row.item_id, null);
  }
  if (episodeIds.length) {
    const repRows = await db
      .selectFrom("episode_representations as r")
      .innerJoin("episode_representation_files as ef", "ef.representation_id", "r.id")
      .innerJoin("file_assets as f", "f.id", "ef.file_asset_id")
      .select(["r.episode_identity_id as item_id", "r.id as representation_id", "f.id as file_id", "f.path", "f.import_quality"])
      .where("r.episode_identity_id", "in", episodeIds)
      .where("f.missing_since", "is", null)
      .execute();
    for (const row of repRows) add({ key: row.file_id, path: row.path, import_quality: row.import_quality }, row.item_id, row.representation_id);
    const legacyRows = await db
      .selectFrom("episode_file_mappings as ef")
      .innerJoin("file_assets as f", "f.id", "ef.file_asset_id")
      .select(["ef.episode_identity_id as item_id", "f.id as file_id", "f.path", "f.import_quality"])
      .where("ef.episode_identity_id", "in", episodeIds)
      .where("f.missing_since", "is", null)
      .execute();
    for (const row of legacyRows) add({ key: row.file_id, path: row.path, import_quality: row.import_quality }, row.item_id, null);
  }
  const presentComics = new Set(
    comicIds.length
      ? (
          await db
            .selectFrom("comic_issues as c")
            .innerJoin("file_assets as f", "f.id", "c.file_asset_id")
            .select("c.identity_id")
            .where("c.identity_id", "in", comicIds)
            .where("f.missing_since", "is", null)
            .execute()
        ).map((row) => row.identity_id)
      : []
  );
  for (const grab of active) {
    const ref = grab.resource_ref!;
    if (ref.startsWith("comic-issue:")) {
      if (presentComics.has(ref.slice("comic-issue:".length))) out.set(grab.id, { from: null, to: null });
      continue;
    }
    const prefix = ref.startsWith("movie:") ? "movie:" : ref.startsWith("episode:") ? "episode:" : null;
    if (!prefix) continue;
    const itemId = ref.slice(prefix.length);
    const current = files.get(grab.representation_slot_id ? `${itemId}|${grab.representation_slot_id}` : itemId) ?? [];
    const unique = [...new Map(current.map((file) => [file.key, file])).values()];
    if (!unique.length) continue;
    const best = unique
      .map(fileQuality)
      .filter((quality): quality is QualityName => quality !== null)
      .sort((a, b) => qualityRank(b) - qualityRank(a))[0] ?? null;
    out.set(grab.id, { from: best, to: knownQuality(classifyQuality(parseRelease(grab.release_title).quality)) });
  }
  return out;
}
