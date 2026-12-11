import { lstat } from "node:fs/promises";
import path from "node:path";
import type { Db } from "@mediarr/database";
import {
  containPath,
  isWithin,
  realPathAllowingMissing,
  type RegisteredRoot,
} from "@mediarr/storage";
import { assertRenameTorrentOwnership } from "./renameEvidence.js";
import { resolveRootMoveTarget } from "./rootMove.js";
import { readStorageTiers } from "./storageBudget.js";
import { videoLibraryVisibilityPredicate } from "./videoLibraryFilters.js";

const DAY = 24 * 3600_000;
const MAX_TITLES = 100;
const MAX_FILES = 250;
export interface ArchiveObservation {
  deviceId: string;
  inode: string;
  sizeBytes: number;
  mtime: string;
  kind: "file" | "directory" | "other";
}
export async function observeArchivePath(file: string): Promise<ArchiveObservation> {
  const info = await lstat(file, { bigint: true });
  return {
    deviceId: String(info.dev),
    inode: String(info.ino),
    sizeBytes: Number(info.size),
    mtime: new Date(Number(info.mtimeMs)).toISOString(),
    kind: info.isFile() ? "file" : info.isDirectory() ? "directory" : "other",
  };
}
interface ArchiveProposal {
  resourceRef: string;
  title: string;
  fileCount: number;
  bytes: number;
  lastReportedPlayAt: string;
  targetRootFolderIds: string[];
  handoff: { policy: string; preview: string; review: string; apply: string };
}

/** Advice only. Date/tier observations cannot grant relocation, deletion or retention authority. */
export async function coldArchiveProposals(input: {
  db: Db;
  roots: RegisteredRoot[];
  adult: boolean;
  domain: "movie" | "series";
  after?: string;
  limit?: number;
  now?: Date;
  observe?: (file: string) => Promise<ArchiveObservation>;
}) {
  const { db, domain } = input;
  const observe = input.observe ?? observeArchivePath;
  const now = (input.now ?? new Date()).getTime();
  const limit = Math.max(1, Math.min(100, Math.trunc(input.limit ?? 25)));
  const tiers = await readStorageTiers(db);
  const folders = await db
    .selectFrom("root_folders")
    .selectAll()
    .where("domain", "=", domain)
    .orderBy("id")
    .limit(101)
    .execute();
  const targets: { id: string; label: string; deviceId: string }[] = [];
  for (const folder of folders.slice(0, 100)) {
    try {
      const target = await resolveRootMoveTarget(db, input.roots, domain, folder.id);
      const object = await observe(target.path);
      if (object.kind === "directory" && tiers[object.deviceId] === "cold")
        targets.push({ id: target.id, label: target.label, deviceId: object.deviceId });
    } catch {
      /* Unknown, private, missing or unregistered targets are not suggestions. */
    }
  }
  let query = db
    .selectFrom(domain === "movie" ? "movies" : "series")
    .select(["identity_id", "title"])
    .where(videoLibraryVisibilityPredicate(domain, input.adult));
  if (input.after) query = query.where("identity_id", ">", input.after);
  const titles = await query
    .orderBy("identity_id")
    .limit(MAX_TITLES + 1)
    .execute();
  const proposals: ArchiveProposal[] = [];
  const skipped = {
    noColdTarget: 0,
    incompleteFiles: 0,
    currentFileUnknown: 0,
    playbackUnknownOrRecent: 0,
    torrentOrOwnershipUnknown: 0,
  };
  let examined = 0;
  let cursor: string | null = null;
  for (const title of titles.slice(0, MAX_TITLES)) {
    examined++;
    cursor = title.identity_id;
    if (!targets.length) {
      skipped.noColdTarget++;
      continue;
    }
    const direct =
      domain === "movie"
        ? db
            .selectFrom("movie_edition_files as f")
            .innerJoin("movie_editions as e", "e.id", "f.edition_id")
            .select("f.file_asset_id")
            .where("e.movie_identity_id", "=", title.identity_id)
        : db
            .selectFrom("episode_file_mappings as f")
            .innerJoin("episodes as e", "e.identity_id", "f.episode_identity_id")
            .select("f.file_asset_id")
            .where("e.series_identity_id", "=", title.identity_id);
    const alternate =
      domain === "movie"
        ? db
            .selectFrom("movie_representation_files as f")
            .innerJoin("movie_representations as r", "r.id", "f.representation_id")
            .innerJoin("movie_editions as e", "e.id", "r.edition_id")
            .select("f.file_asset_id")
            .where("e.movie_identity_id", "=", title.identity_id)
        : db
            .selectFrom("episode_representation_files as f")
            .innerJoin("episode_representations as r", "r.id", "f.representation_id")
            .innerJoin("episodes as e", "e.identity_id", "r.episode_identity_id")
            .select("f.file_asset_id")
            .where("e.series_identity_id", "=", title.identity_id);
    const mappings = await direct
      .union(alternate)
      .limit(MAX_FILES + 1)
      .execute();
    if (!mappings.length || mappings.length > MAX_FILES) {
      skipped.incompleteFiles++;
      continue;
    }
    const ids = mappings.map((row) => row.file_asset_id);
    const files = await db.selectFrom("file_assets").selectAll().where("id", "in", ids).execute();
    if (
      files.length !== ids.length ||
      files.some((file) => file.missing_since !== null || !file.mtime)
    ) {
      skipped.incompleteFiles++;
      continue;
    }
    const proven: { sourcePath: string; deviceId: string; inode: string }[] = [];
    let bytes = 0;
    let invalid = false;
    for (const file of files) {
      try {
        const contained = await containPath(
          file.path,
          input.roots.filter(
            (root) => root.kind === "library" && root.domain === domain && root.writable
          )
        );
        for (const privateRoot of input.roots.filter(
          (root) => root.id === "library:adult" || root.domain === "adult"
        )) {
          if (
            isWithin(path.resolve(privateRoot.path), path.resolve(file.path)) ||
            isWithin(await realPathAllowingMissing(privateRoot.path), contained.realPath)
          )
            throw new Error("Private file is outside this archive domain");
        }
        const object = await observe(file.path);
        if (
          object.kind !== "file" ||
          !Number.isSafeInteger(object.sizeBytes) ||
          object.sizeBytes !== Number(file.size_bytes) ||
          object.mtime !== file.mtime ||
          tiers[object.deviceId] !== "hot"
        )
          throw new Error("Source is not currently proven on hot storage");
        const claim = await db
          .selectFrom("ownership_claims as c")
          .innerJoin("physical_files as p", "p.id", "c.physical_file_id")
          .select("c.id")
          .where("c.owner_kind", "=", "library")
          .where("c.owner_ref", "=", file.id)
          .where("c.active", "=", 1)
          .where("c.path", "=", file.path)
          .where("p.device_id", "=", object.deviceId)
          .where("p.inode", "=", object.inode)
          .where("p.size_bytes", "=", object.sizeBytes)
          .executeTakeFirst();
        if (!claim) throw new Error("Current library ownership is unknown");
        proven.push({ sourcePath: file.path, deviceId: object.deviceId, inode: object.inode });
        bytes += object.sizeBytes;
        if (!Number.isSafeInteger(bytes)) throw new Error("Byte total cannot be represented");
      } catch {
        invalid = true;
        break;
      }
    }
    if (invalid) {
      skipped.currentFileUnknown++;
      continue;
    }
    // Existing relocation deliberately refuses an active torrent object. Preserve that fence.
    try {
      await assertRenameTorrentOwnership(db, proven);
    } catch {
      skipped.torrentOrOwnershipUnknown++;
      continue;
    }
    const states = await db
      .selectFrom("media_server_play_states as s")
      .innerJoin("integrations as i", "i.id", "s.integration_id")
      .select([
        "s.file_asset_id",
        "s.played",
        "s.last_played_at",
        "s.observed_at",
        "s.file_size_bytes",
        "s.file_mtime",
      ])
      .where("s.file_asset_id", "in", ids)
      .where("i.enabled", "=", 1)
      .limit(2501)
      .execute();
    let latest: string | null = null;
    let unknown = states.length > 2500;
    for (const file of files) {
      // An enabled server's stale/unknown binding is still conflicting evidence, not an absent row.
      const matching = states.filter((state) => state.file_asset_id === file.id);
      if (!matching.length) {
        unknown = true;
        break;
      }
      for (const state of matching) {
        const observed = Date.parse(state.observed_at);
        const played = state.last_played_at ? Date.parse(state.last_played_at) : NaN;
        if (
          state.file_size_bytes === null ||
          Number(state.file_size_bytes) !== Number(file.size_bytes) ||
          state.file_mtime !== file.mtime ||
          !Number.isFinite(observed) ||
          observed > now ||
          now - observed > 2 * DAY ||
          (state.played !== 0 && state.played !== 1) ||
          (state.played === 1 && !Number.isFinite(played)) ||
          (state.last_played_at !== null && (!Number.isFinite(played) || played > observed))
        ) {
          unknown = true;
          break;
        }
        if (Number.isFinite(played) && (!latest || played > Date.parse(latest)))
          latest = new Date(played).toISOString();
      }
      if (unknown) break;
    }
    const watched =
      domain === "movie"
        ? await db
            .selectFrom("trakt_watched")
            .select("last_watched_at")
            .where("identity_id", "=", title.identity_id)
            .limit(2)
            .execute()
        : await db
            .selectFrom("trakt_watched as t")
            .innerJoin("episodes as e", "e.identity_id", "t.identity_id")
            .select("t.last_watched_at")
            .where("e.series_identity_id", "=", title.identity_id)
            .limit(2501)
            .execute();
    if (
      watched.length > 2500 ||
      watched.some(
        (row) => !row.last_watched_at || !Number.isFinite(Date.parse(row.last_watched_at))
      )
    )
      unknown = true;
    for (const row of watched)
      if (
        row.last_watched_at &&
        Number.isFinite(Date.parse(row.last_watched_at)) &&
        (!latest || Date.parse(row.last_watched_at) > Date.parse(latest))
      )
        latest = row.last_watched_at;
    if (unknown || !latest || now - Date.parse(latest) < 365 * DAY) {
      skipped.playbackUnknownOrRecent++;
      continue;
    }
    const resourceRef = `${domain}:${title.identity_id}`;
    proposals.push({
      resourceRef,
      title: title.title,
      fileCount: files.length,
      bytes,
      lastReportedPlayAt: latest,
      targetRootFolderIds: targets.map((target) => target.id),
      handoff: {
        policy: `/library/root-move-policy?resourceRef=${encodeURIComponent(resourceRef)}`,
        preview: "/library/root-move-preview",
        review: "/library/root-move-review",
        apply: "/library/root-move-apply",
      },
    });
    if (proposals.length >= limit) break;
  }
  const hasMore = examined < titles.length;
  return {
    proposals,
    targets: targets.map(({ id, label }) => ({ id, label })),
    examined,
    skipped,
    nextCursor: hasMore ? cursor : null,
    incomplete: hasMore || folders.length > 100,
    evidence: {
      oldestPlayDays: 365,
      maximumObservationAgeHours: 48,
      movementRequiresFreshReview: true,
      activeTorrentObjectsExcluded: true,
    },
  };
}
