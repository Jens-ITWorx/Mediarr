import path from "node:path";
import type { Db } from "@mediarr/database";

/**
 * Files imported from Sonarr were once linked to episodes by season and episode number alone. Sonarr
 * numbers series the TheTVDB way, Mediarr the TMDB way, and for some series those differ: "Friends -
 * S06E17 - The One with Unagi" landed on S06E17 "The One Where Ross Dates a Student", while Unagi is
 * S06E16 here. The episode title in the file name says where such a file belongs.
 *
 * A file moves only when all of this holds: it is linked to exactly one episode and names one
 * episode; its title differs from that episode's title; exactly one episode of the same series carries
 * that title; no other file moves onto that episode; that episode has no file of its own that already
 * names it; the file fills no quality slot; and the series uses Mediarr's default episode order.
 * Database only; no file is touched. Safe to repeat: a moved file names its new episode.
 */

export interface EpisodeRelinkReport {
  /** Files moved to the episode their name gives. */
  moved: number;
  /** Series that had a file moved. */
  series: number;
  /** Files whose title names another episode, left alone because one of the rules above failed. */
  held: number;
}

/** Letters and digits only, so punctuation, case and accents do not count. */
export function titleKey(title: string | null | undefined): string {
  return (title ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

/** Titles that say nothing about which episode it is. */
const GENERIC = /^(?:episode|aflevering|afl|tba|tbd|untitled|part|deel|chapter|pilot)?\d*$/;

export interface FileEpisodeName {
  /** The name has a range such as S01E01-E02. */
  several: boolean;
  /** Possible titles, shortest first: the parts between " - " after SxxEyy, without the last (quality). */
  titles: string[];
}

/** What a Sonarr-style file name ("Show - S01E02 - Title - Quality.mkv") says about its episode. */
export function fileEpisodeName(filePath: string): FileEpisodeName | null {
  const name = path.posix.basename(filePath.replaceAll("\\", "/"));
  const match = / - S\d{1,4}E\d{1,4}((?:-?E\d{1,4})*) - (.+)$/i.exec(name);
  if (!match) return null;
  const parts = match[2]!.split(" - ");
  if (parts.length < 2) return null;
  const titles: string[] = [];
  for (let end = 1; end < parts.length; end++) titles.push(parts.slice(0, end).join(" - "));
  return { several: Boolean(match[1]), titles };
}

const ROMAN: Record<string, number> = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6 };
const PART = /^(.*?)\s*(?:\((?:part\s*)?(\d{1,2}|i{1,3}|iv|vi?)\)|,?\s+(?:part|pt\.?|episode|ep\.?)\s*(\d{1,2}|i{1,3}|iv|vi?))$/i;

/** "Title (2)" or "Title Part 2": the title without its part marker, and the part number. */
export function partTitle(title: string): { base: string; part: number } | null {
  const match = PART.exec(title.trim());
  if (!match || !match[1]) return null;
  const raw = (match[2] ?? match[3])!.toLowerCase();
  const part = ROMAN[raw] ?? Number(raw);
  return Number.isInteger(part) && part > 0 ? { base: match[1], part } : null;
}

function names(file: FileEpisodeName, key: string): boolean {
  return file.titles.some((title) => {
    const own = titleKey(title);
    return own === key || (own.length >= 4 && key.length >= 4 && (own.includes(key) || key.includes(own)));
  });
}

export interface Link {
  episodeId: string;
  assetId: string;
  path: string;
  seriesId: string;
}

export interface EpisodeRow {
  identity_id: string;
  series_identity_id: string;
  title: string | null;
  season_number?: number | null;
  episode_number?: number | null;
}

/** The file and the episode title name the same part of the same story ("(3)" and "(III)"). */
function samePart(file: FileEpisodeName, title: string | null): boolean {
  const own = partTitle(title ?? "");
  if (!own) return false;
  return file.titles.some((candidate) => {
    const split = partTitle(candidate);
    return split !== null && split.part === own.part && titleKey(split.base) === titleKey(own.base);
  });
}

/** Parts of one story sit in the same season, a few numbers apart. */
const PART_REACH = 4;

/** The moves the rules above allow, and how many named files they hold back. */
export function planEpisodeRelinks(
  links: readonly Link[],
  episodes: readonly EpisodeRow[],
  customOrder: ReadonlySet<string>,
  inSlot: ReadonlySet<string>
): { moves: { link: Link; target: string }[]; held: number } {
  let held = 0;
  const titleOf = new Map(episodes.map((row) => [row.identity_id, titleKey(row.title)]));
  const rowOf = new Map(episodes.map((row) => [row.identity_id, row]));
  const near = (from: string, to: string): boolean => {
    const a = rowOf.get(from);
    const b = rowOf.get(to);
    return (
      a?.season_number != null && a.season_number === b?.season_number &&
      a.episode_number != null && b.episode_number != null &&
      Math.abs(a.episode_number - b.episode_number) <= PART_REACH
    );
  };
  // title key -> episodes with it, per series
  const byTitle = new Map<string, Map<string, string[]>>();
  for (const row of episodes) {
    const key = titleKey(row.title);
    if (!key) continue;
    const series = byTitle.get(row.series_identity_id) ?? new Map<string, string[]>();
    series.set(key, [...(series.get(key) ?? []), row.identity_id]);
    byTitle.set(row.series_identity_id, series);
  }
  const episodesOfAsset = new Map<string, number>();
  for (const link of links) episodesOfAsset.set(link.assetId, (episodesOfAsset.get(link.assetId) ?? 0) + 1);
  const filesOfEpisode = Map.groupBy(links, (link) => link.episodeId);

  const moves: { link: Link; target: string; part: { base: string; part: number } | null }[] = [];
  for (const link of links) {
    const file = fileEpisodeName(link.path);
    const current = titleOf.get(link.episodeId);
    if (!file || !current || GENERIC.test(current)) continue;
    if (names(file, current) || samePart(file, rowOf.get(link.episodeId)?.title ?? null)) continue;
    const series = byTitle.get(link.seriesId);
    const found = new Set<string>();
    for (const title of file.titles) {
      const key = titleKey(title);
      if (key.length < 4 || GENERIC.test(key)) continue;
      for (const id of series?.get(key) ?? []) found.add(id);
    }
    // "Title (2)" with no episode of that exact name: part two of the one
    // episode called "Title" (a two-parter the catalog counts as one).
    let part: { base: string; part: number } | null = null;
    if (found.size === 0) {
      for (const title of file.titles) {
        const split = partTitle(title);
        const key = split ? titleKey(split.base) : "";
        if (!split || key.length < 4 || GENERIC.test(key)) continue;
        const ids = (series?.get(key) ?? []).filter((id) => near(link.episodeId, id));
        if (ids.length > 0) part = split;
        for (const id of ids) found.add(id);
      }
    }
    if (found.size === 0) continue;
    if (
      found.size !== 1 ||
      file.several ||
      episodesOfAsset.get(link.assetId) !== 1 ||
      inSlot.has(link.assetId) ||
      customOrder.has(link.seriesId)
    ) {
      held++;
      continue;
    }
    moves.push({ link, target: [...found][0]!, part });
  }
  // Different parts may join one episode; two files for one place may not.
  const place = (move: { target: string; part: { part: number } | null }) => `${move.target}|${move.part?.part ?? "whole"}`;
  const onto = new Map<string, number>();
  for (const move of moves) onto.set(place(move), (onto.get(place(move)) ?? 0) + 1);
  const wholeOnto = new Set(moves.filter((move) => !move.part).map((move) => move.target));
  const leaving = new Set(moves.map((move) => `${move.link.episodeId}|${move.link.assetId}`));
  const approved = moves.filter(({ link, target, part }) => {
    const key = titleOf.get(target)!;
    const ownFile = (filesOfEpisode.get(target) ?? []).some((other) => {
      if (leaving.has(`${other.episodeId}|${other.assetId}`)) return false;
      const name = fileEpisodeName(other.path);
      if (name === null || !names(name, key)) return false;
      // A part joins the other parts of its episode: only a file of the same
      // part number (or a whole one) already fills the place.
      if (!part) return true;
      const theirs = name.titles.map(partTitle).find((split) => split && titleKey(split.base) === key);
      return !theirs || theirs.part === part.part;
    });
    const ok =
      onto.get(place({ target, part })) === 1 && !(part && wholeOnto.has(target)) && !ownFile && link.episodeId !== target;
    if (!ok) held++;
    return ok;
  });
  return { moves: approved.map(({ link, target }) => ({ link, target })), held };
}

export async function relinkEpisodeFilesByTitle(db: Db): Promise<EpisodeRelinkReport> {
  const [links, episodes, ordered, slotted] = await Promise.all([
    db
      .selectFrom("episode_file_mappings as m")
      .innerJoin("episodes as e", "e.identity_id", "m.episode_identity_id")
      .innerJoin("file_assets as f", "f.id", "m.file_asset_id")
      .select(["m.episode_identity_id as episodeId", "m.file_asset_id as assetId", "f.path", "e.series_identity_id as seriesId"])
      .where("f.missing_since", "is", null)
      .execute(),
    db.selectFrom("episodes").select(["identity_id", "series_identity_id", "title", "season_number", "episode_number"]).execute(),
    db.selectFrom("series_episode_order_selections").select("series_identity_id").execute(),
    db.selectFrom("episode_representation_files").select("file_asset_id").execute(),
  ]);
  const { moves, held } = planEpisodeRelinks(
    links,
    episodes,
    new Set(ordered.map((row) => row.series_identity_id)),
    new Set(slotted.map((row) => row.file_asset_id))
  );
  const report: EpisodeRelinkReport = { moved: 0, series: 0, held };
  if (!moves.length) return report;
  await db.transaction().execute(async (trx) => {
    for (const { link, target } of moves) {
      await trx
        .deleteFrom("episode_file_mappings")
        .where("episode_identity_id", "=", link.episodeId)
        .where("file_asset_id", "=", link.assetId)
        .execute();
      await trx
        .insertInto("episode_file_mappings")
        .values({ episode_identity_id: target, file_asset_id: link.assetId })
        .onConflict((oc) => oc.columns(["episode_identity_id", "file_asset_id"]).doNothing())
        .execute();
    }
  });
  report.moved = moves.length;
  report.series = new Set(moves.map(({ link }) => link.seriesId)).size;
  return report;
}
