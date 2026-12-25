import type { AttentionInbox } from "./operations.js";
import path from "node:path";
import { sql, type Db } from "@mediarr/database";

/**
 * Lidarr (and many rippers) file albums with several discs as `Album (Year)/CD 01/…`,
 * `Album/Digital Media 02/…` or `Album/Disc 3/…`. Such a folder is one disc of the album in its
 * parent folder, never an album of its own.
 */
const DISC_FOLDER =
  /^(CD|CDs|Disc|Disk|Digital Media|Vinyl|(?:\d{1,2}(?:\.\d)?"\s*)?Vinyl|Cassette|DVD|DVD-Audio|SACD|Blu-ray|HDCD|LP|Hybrid SACD|Enhanced CD|Copy Control CD|Data CD|DualDisc|MiniDisc|DCC|USB Flash Drive|SHM-CD|Blu-spec CD)[ _.-]*0*([1-9]\d{0,2})$/i;

export interface DiscFolder {
  /** the medium as the folder names it, e.g. "CD", "Digital Media", "Vinyl" */
  medium: string;
  disc: number;
}

export function parseDiscFolder(name: string): DiscFolder | null {
  const match = DISC_FOLDER.exec(name.trim());
  if (!match) return null;
  const disc = Number(match[2]);
  if (!Number.isSafeInteger(disc) || disc < 1 || disc > 999) return null;
  const word = match[1]!.trim();
  // "Disc"/"Disk" only number the disc; they say nothing about the medium.
  return { medium: /^dis[ck]$/i.test(word) ? "" : word, disc };
}

/** The album folder of a track file: the parent when the file sits in a disc folder. */
export function musicAlbumDirectory(filePath: string): { directory: string; discFolder: DiscFolder | null } {
  const directory = path.dirname(filePath);
  const discFolder = parseDiscFolder(path.basename(directory));
  return discFolder && path.dirname(directory) !== directory
    ? { directory: path.dirname(directory), discFolder }
    : { directory, discFolder: null };
}

/** Reads an edition's stored media list; anything malformed reads as unknown. */
export function readMediaFormats(value: string | null | undefined): (string | null)[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.length > 999) return [];
    return parsed.map((item) => (typeof item === "string" && item.trim() && item.length <= 100 ? item.trim() : null));
  } catch {
    return [];
  }
}

/** Records one disc's medium without overwriting a medium already known for that disc. */
export function withMediaFormat(value: string | null | undefined, disc: number, medium: string): string | null {
  const formats = readMediaFormats(value);
  if (!medium || disc < 1 || disc > 999) return formats.length ? JSON.stringify(formats) : (value ?? null);
  if (formats[disc - 1]) return JSON.stringify(formats);
  while (formats.length < disc) formats.push(null);
  formats[disc - 1] = medium;
  return JSON.stringify(formats);
}

const EXISTING_PREFIX = "Existing files: ";
const LOOSE_SUFFIX = " (loose tracks)";

/**
 * The scan's edition for an album folder. Tracks loose in a folder that also has disc folders
 * are mostly another release (a single, a second copy) and get an edition of their own.
 */
export function existingEditionName(albumDirectory: string, besideDiscFolders = false): string {
  return `${EXISTING_PREFIX}${albumDirectory}${besideDiscFolders ? LOOSE_SUFFIX : ""}`;
}

/** Tables that pin a music edition by id; an edition named in any of them is left for review. */
const EDITION_REFERENCES = [
  "music_file_assignments",
  "music_import_fulfillments",
  "music_rendition_imports",
  "music_representation_files",
  "music_representation_release_grants",
  "music_representations",
] as const;

export interface DiscEditionMergeReport {
  /** albums whose disc folder editions were joined into one album folder edition */
  merged: number;
  /** disc folder editions removed after their tracks moved */
  editionsRemoved: number;
  tracksMoved: number;
  /** albums whose loose tracks clashed with a disc and now form an edition of their own */
  looseSplit: number;
  /** albums left alone: another record pins an edition, or two discs claim the same track */
  held: number;
  /** Groups outside the startup budget have not been checked for conflicts. */
  remaining: number;
  /** the held album folders (at most HELD_SAMPLE), so the operator can find them */
  heldAlbums: { directory: string; reason: "duplicate-track" | "in-use" }[];
}

const HELD_SAMPLE = 50;

/**
 * Repairs the library scan of albums filed with disc folders: each `CD 01`, `CD 02` folder had
 * become an edition of its own ("Existing files: …/CD 01"). Joins them into the album folder's
 * edition, keeps every track and file mapping, records each disc's medium and the disc count.
 * Only touches unreviewed "Existing files" editions without a MusicBrainz release and without any
 * other record pointing at them; it never changes a file on disk. Safe to run again.
 */
export async function mergeDiscFolderEditions(db: Db, options: { limit?: number } = {}): Promise<DiscEditionMergeReport> {
  const report: DiscEditionMergeReport = { merged: 0, editionsRemoved: 0, tracksMoved: 0, looseSplit: 0, held: 0, remaining: 0, heldAlbums: [] };
  const rows = await db
    .selectFrom("album_editions")
    .select(["id", "album_group_identity_id as albumId", "name", "is_default as isDefault", "disc_count as discCount", "media_formats as mediaFormats"])
    .where("name", "like", `${EXISTING_PREFIX}%`)
    .where("external_release_id", "is", null)
    .orderBy("id")
    .execute();
  const groups = new Map<string, { albumId: string; directory: string; discs: { id: string; disc: DiscFolder; isDefault: number }[] }>();
  for (const row of rows) {
    const directory = row.name!.slice(EXISTING_PREFIX.length);
    const discFolder = parseDiscFolder(path.basename(directory));
    if (!discFolder || path.dirname(directory) === directory) continue;
    const parent = path.dirname(directory);
    const key = `${row.albumId}\u0000${parent}`;
    const group = groups.get(key) ?? { albumId: row.albumId, directory: parent, discs: [] };
    group.discs.push({ id: row.id, disc: discFolder, isDefault: row.isDefault });
    groups.set(key, group);
  }
  const batch = [...groups.values()].slice(0, Math.max(0, options.limit ?? 5000));
  report.remaining = groups.size - batch.length;
  for (const group of batch) {
    const outcome = await db.transaction().execute(async (trx) => {
      const targetName = `${EXISTING_PREFIX}${group.directory}`;
      const parent = await trx
        .selectFrom("album_editions")
        .select(["id", "is_default as isDefault", "disc_count as discCount", "media_formats as mediaFormats"])
        .where("album_group_identity_id", "=", group.albumId)
        .where("name", "=", targetName)
        .where("external_release_id", "is", null)
        .executeTakeFirst();
      // Without an album folder edition, the lowest disc's edition becomes the album's.
      const sources = [...group.discs].sort((a, b) => a.disc.disc - b.disc.disc || a.id.localeCompare(b.id)).map((disc) => disc.id);
      const involved = parent ? [parent.id, ...sources] : sources;
      for (const table of EDITION_REFERENCES) {
        const pinned = await trx
          .selectFrom(table as never)
          .select(sql<number>`1`.as("present"))
          .where(sql.ref("edition_id"), "in", involved as never)
          .limit(1)
          .executeTakeFirst();
        if (pinned) return "in-use" as const;
      }
      const tracks = await trx
        .selectFrom("tracks")
        .select(["id", "album_edition_id as editionId", "disc_number as disc", "track_number as track"])
        .where("album_edition_id", "in", involved)
        .execute();
      const clashes = (list: typeof tracks) => {
        const seen = new Set<string>();
        for (const track of list) {
          const slot = `${track.disc}:${track.track}`;
          if (seen.has(slot)) return true;
          seen.add(slot);
        }
        return false;
      };
      let looseParent: typeof parent = undefined;
      if (clashes(tracks)) {
        // Discs that claim the same track cannot be joined. Loose tracks that clash with a disc
        // are another release in the same folder: they keep an edition of their own.
        const discTracks = tracks.filter((track) => track.editionId !== parent?.id);
        if (!parent || clashes(discTracks)) return "duplicate-track" as const;
        const looseName = existingEditionName(group.directory, true);
        const taken = await trx
          .selectFrom("album_editions")
          .select("id")
          .where("album_group_identity_id", "=", group.albumId)
          .where("name", "=", looseName)
          .executeTakeFirst();
        if (taken) return "duplicate-track" as const;
        await trx.updateTable("album_editions").set({ name: looseName, is_default: 0 }).where("id", "=", parent.id).execute();
        looseParent = parent;
        tracks.splice(0, tracks.length, ...discTracks);
      }
      const joinInto = looseParent ? undefined : parent;
      const movedTracks = tracks.filter((track) => track.editionId !== (joinInto?.id ?? sources[0]));
      const targetId = joinInto?.id ?? sources[0]!;
      let mediaFormats = joinInto?.mediaFormats ?? null;
      for (const disc of group.discs) mediaFormats = withMediaFormat(mediaFormats, disc.disc.disc, disc.disc.medium);
      const discCount = Math.max(1, joinInto?.discCount ?? 1, ...tracks.map((track) => track.disc), ...group.discs.map((d) => d.disc.disc));
      const isDefault = (parent?.isDefault ?? 0) === 1 || group.discs.some((disc) => disc.isDefault === 1) ? 1 : 0;
      if (movedTracks.length)
        await trx.updateTable("tracks").set({ album_edition_id: targetId }).where("id", "in", movedTracks.map((t) => t.id)).execute();
      await trx
        .updateTable("album_editions")
        .set({ name: targetName, disc_count: discCount, media_formats: mediaFormats, is_default: isDefault })
        .where("id", "=", targetId)
        .execute();
      const emptied = sources.filter((id) => id !== targetId);
      if (emptied.length) await trx.deleteFrom("album_editions").where("id", "in", emptied).execute();
      return { moved: movedTracks.length, removed: emptied.length, loose: looseParent !== undefined };
    });
    if (outcome === "in-use" || outcome === "duplicate-track") {
      report.held++;
      if (report.heldAlbums.length < HELD_SAMPLE) report.heldAlbums.push({ directory: group.directory, reason: outcome });
    } else {
      report.merged++;
      report.tracksMoved += outcome.moved;
      report.editionsRemoved += outcome.removed;
      if (outcome.loose) report.looseSplit++;
    }
  }
  return report;
}

type AttentionSink = Pick<AttentionInbox, "raise" | "recover">;

/** "Artist/Album" for an album folder, short enough for a list. */
const albumLabel = (directory: string) => directory.split(/[\\/]/).filter(Boolean).slice(-2).join("/");

/**
 * One Attention item while albums with disc folders stay split, naming them and saying what to do;
 * it clears once a run holds nothing. Only a run that looked at every album may clear it.
 */
export async function reportHeldDiscFolders(attention: AttentionSink, report: DiscEditionMergeReport): Promise<void> {
  const fingerprint = "music:disc-folders-held";
  if (report.held === 0) {
    if (report.remaining === 0) await attention.recover(fingerprint);
    return;
  }
  const duplicate = report.heldAlbums.filter((album) => album.reason === "duplicate-track");
  const inUse = report.heldAlbums.filter((album) => album.reason === "in-use");
  const list = (albums: typeof report.heldAlbums) =>
    albums.slice(0, 20).map((album) => albumLabel(album.directory)).join("; ") + (albums.length > 20 ? `; and ${albums.length - 20} more` : "");
  const parts: string[] = [];
  if (duplicate.length)
    parts.push(`More than one track has the same disc and track number in these albums: ${list(duplicate)}. Check the disc and track tags against the disc folders before making changes. Matching numbers alone do not prove the files are copies.`);
  if (inUse.length)
    parts.push(`These albums already have imports or versions linked to one of their discs, so Mediarr does not change them by itself: ${list(inUse)}.`);
  if (report.held > report.heldAlbums.length) parts.push(`${report.held} albums in total.`);
  if (report.remaining) parts.push(`${report.remaining} more album folders have not been checked yet.`);
  await attention.raise({
    fingerprint,
    kind: "music-disc-folders-held",
    severity: "info",
    title:
      report.held === 1
        ? "1 album with disc folders still shows each disc separately"
        : `${report.held} albums with disc folders still show each disc separately`,
    detail: parts.join(" "),
    source: "music.disc-folders",
    actions: ["resolve"],
  });
}

/** The music naming templates, in the order the settings store them. */
export type MusicNamingTemplateKey = "artistFolder" | "albumFolder" | "trackFile" | "multiDiscTrackFile";
export const MUSIC_NAMING_SETTING_KEYS = [
  "naming.artistFolder",
  "naming.albumFolder",
  "naming.trackFile",
  "naming.multiDiscTrackFile",
];

/** What the multi-disc template needs from an edition: its disc count and this disc's medium. */
export function musicDiscNaming(
  discCount: unknown,
  mediaFormats: string | null | undefined,
  disc: number
): { discCount: number; medium: string | null } {
  const count = typeof discCount === "number" && Number.isSafeInteger(discCount) && discCount > 0 ? discCount : 1;
  return { discCount: count, medium: readMediaFormats(mediaFormats)[disc - 1] ?? null };
}
