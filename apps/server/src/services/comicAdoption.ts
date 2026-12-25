import { constants } from "node:fs";
import { access, lstat, open, readdir } from "node:fs/promises";
import path from "node:path";
import { nowIso, type Db } from "@mediarr/database";
import { ComicRepository, comicVineSeriesTargets } from "@mediarr/comics";

/**
 * Comics without Mylar. Mylar leaves a `cvinfo` file in every series folder it follows, holding
 * the ComicVine volume URL (".../4050-91273/"). Mediarr reads it to link the series to ComicVine
 * and to take over following it; no Mylar API key or running Mylar is needed. A followed series
 * gets ONE comic-series monitor source: it records ComicVine's issues of the volume as monitored
 * issues, and the Hunt loop then searches those the library lacks (Mylar's "Wanted").
 */

const VOLUME = /4050-([1-9][0-9]{0,11})(?![0-9])/;
const ALIAS_NAMESPACES = ["comic", "comic-series"] as const;
/** ComicVine allows about 200 requests an hour per resource; new sources start spread out. */
const SOURCE_STAGGER_MS = 60_000;
/** A volume's issue list changes weekly at most; six hours keeps 200 series under the limit. */
const SOURCE_POLL_SECONDS = 6 * 60 * 60;

/**
 * Mediarr takes comics over from Mylar only once it can write into the comic library: until then
 * a download could not be imported and would pile up in the data directory.
 */
export async function comicLibraryWritable(root: string): Promise<boolean> {
  try {
    await access(root, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function cvinfoIds(text: string) {
  return new Set(Array.from(text.matchAll(new RegExp(VOLUME, "g")), (match) => match[1]!));
}

export function parseCvinfo(text: string): string | null {
  const ids = cvinfoIds(text);
  return ids.size === 1 ? [...ids][0]! : null;
}

/** Reads the ComicVine volume id from a series folder's cvinfo, if Mylar left one. */
export async function readCvinfoVolume(directory: string): Promise<string | null> {
  return parseCvinfo(await readCvinfoText(directory) ?? "");
}

async function readCvinfoText(directory: string): Promise<string | null> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    return null;
  }
  const [name, other] = names.filter((entry) => entry.toLowerCase() === "cvinfo");
  if (!name || other) return null;
  try {
    const file = path.join(directory, name);
    const before = await lstat(file);
    if (!before.isFile() || before.size > 4096) return null;
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const current = await handle.stat();
      if (!current.isFile() || current.ino !== before.ino || current.dev !== before.dev) return null;
      const bytes = Buffer.alloc(4097);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      return bytesRead > 4096 ? null : bytes.toString("utf8", 0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

export interface ComicAdoptionReport {
  examined: number;
  linked: number;
  followed: number;
  conflicts: number;
  noCvinfo: number;
}

/**
 * Links every comic series that has no ComicVine id yet to the volume in its folder's cvinfo and
 * follows it. Only a NEWLY linked series is switched to followed, so a series the owner later
 * stops following stays unfollowed on the next run. A volume already held by another series is
 * left alone (counted as a conflict for review), never moved. Resolve all folder claims
 * before linking anything. Splits must not be decided by query order or the write limit.
 */
export async function adoptComicSeriesFromCvinfo(
  db: Db,
  options: { signal?: AbortSignal; limit?: number } = {}
): Promise<ComicAdoptionReport> {
  const report: ComicAdoptionReport = { examined: 0, linked: 0, followed: 0, conflicts: 0, noCvinfo: 0 };
  if (options.signal?.aborted || options.limit === 0) return report;
  const linked = db
    .selectFrom("external_aliases")
    .select("identity_id")
    .where("provider", "=", "comicvine")
    .where("namespace", "in", [...ALIAS_NAMESPACES]);
  const candidates = await db
    .selectFrom("comic_series")
    .select(["identity_id", "monitored"])
    .where("identity_id", "not in", linked)
    .orderBy("identity_id")
    .limit(options.limit ?? 5000)
    .execute();
  if (!candidates.length) return report;
  const directories = new Map<string, Set<string>>();
  const volumes = new Map<string, Set<string>>();
  const claimants = new Map<string, Set<string>>();
  // Read paths in bounded batches. No title, archive contents or provider calls are needed.
  let after = "";
  for (;;) {
    if (options.signal?.aborted) return report;
    const files = await db.selectFrom("comic_issues as issue")
      .innerJoin("file_assets as file", "file.id", "issue.file_asset_id")
      .select(["issue.identity_id", "issue.series_identity_id", "file.path"])
      .where("file.missing_since", "is", null)
      .where("issue.identity_id", ">", after)
      .orderBy("issue.identity_id").limit(1000).execute();
    for (const file of files) {
      const directory = path.dirname(file.path);
      const owners = directories.get(directory) ?? new Set<string>();
      owners.add(file.series_identity_id);
      directories.set(directory, owners);
    }
    if (files.length < 1000) break;
    after = files[files.length - 1]!.identity_id;
  }
  for (const [directory, owners] of directories) {
    if (options.signal?.aborted) return report;
    for (const volume of cvinfoIds(await readCvinfoText(directory) ?? "")) {
      const claims = claimants.get(volume) ?? new Set<string>();
      for (const owner of owners) {
        claims.add(owner);
        const ids = volumes.get(owner) ?? new Set<string>();
        ids.add(volume);
        volumes.set(owner, ids);
      }
      claimants.set(volume, claims);
    }
  }
  for (const series of candidates) {
    if (options.signal?.aborted) break;
    report.examined++;
    const [volume, other] = volumes.get(series.identity_id) ?? [];
    if (!volume) {
      report.noCvinfo++;
      continue;
    }
    if (other || claimants.get(volume)?.size !== 1) {
      report.conflicts++;
      continue;
    }
    const outcome = await db.transaction().execute(async (trx) => {
      const holders = await comicVineSeriesTargets(trx, volume);
      const attached = await trx.selectFrom("external_aliases").select("value")
        .where("identity_id", "=", series.identity_id).where("provider", "=", "comicvine")
        .where("namespace", "in", [...ALIAS_NAMESPACES]).executeTakeFirst();
      if (attached || holders.length) return "conflict" as const;
      const repo = new ComicRepository(trx);
      await repo.addSeriesAlias(series.identity_id, "comicvine", "comic", volume);
      if (series.monitored !== 1) {
        await repo.setSeriesMonitored(series.identity_id, true);
        return "followed" as const;
      }
      return "linked" as const;
    });
    if (outcome === "conflict") {
      report.conflicts++;
      continue;
    }
    report.linked++;
    if (outcome === "followed") report.followed++;
  }
  return report;
}

export interface ComicMonitorSources {
  createSource(input: {
    kind: string;
    provider: string;
    locator: string;
    label: string;
    mode: "auto_future";
    identityRef: string;
    pollIntervalSeconds: number;
  }): Promise<string>;
  setPaused(sourceId: string, paused: boolean): Promise<void>;
}

export interface ComicSourceSyncReport {
  created: number;
  paused: number;
  resumed: number;
}

/**
 * Keeps one comic-series monitor source per ComicVine-linked series in step with whether the
 * series is followed: created when first followed, paused when unfollowed, resumed when followed
 * again. Pass seriesId to sync a single series (after a follow toggle).
 */
export async function syncComicSeriesMonitorSources(
  db: Db,
  monitor: ComicMonitorSources,
  options: { seriesId?: string; now?: () => number } = {}
): Promise<ComicSourceSyncReport> {
  const report: ComicSourceSyncReport = { created: 0, paused: 0, resumed: 0 };
  let query = db
    .selectFrom("comic_series")
    .innerJoin("external_aliases", (join) =>
      join
        .onRef("external_aliases.identity_id", "=", "comic_series.identity_id")
        .on("external_aliases.provider", "=", "comicvine")
        .on("external_aliases.namespace", "in", [...ALIAS_NAMESPACES])
    )
    .select([
      "comic_series.identity_id as id",
      "comic_series.title as title",
      "comic_series.monitored as monitored",
      "external_aliases.value as volume",
    ]);
  if (options.seriesId) query = query.where("comic_series.identity_id", "=", options.seriesId);
  const rows = await query.execute();
  const seen = new Set<string>();
  const now = options.now ?? Date.now;
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    const volume = VOLUME.exec(`4050-${row.volume.replace(/^4050-/, "")}`)?.[1];
    if (!volume) continue;
    seen.add(row.id);
    const source = await db
      .selectFrom("monitorable_sources")
      .select(["id", "paused", "mode"])
      .where("kind", "=", "comic-series")
      .where("identity_ref", "=", row.id)
      .executeTakeFirst();
    const followed = row.monitored === 1;
    if (!source) {
      if (!followed) continue;
      const id = await monitor.createSource({
        kind: "comic-series",
        provider: "comic-series",
        locator: volume,
        label: row.title,
        mode: "auto_future",
        identityRef: row.id,
        pollIntervalSeconds: SOURCE_POLL_SECONDS,
      });
      await db
        .updateTable("monitorable_sources")
        .set({ next_check_at: new Date(now() + report.created * SOURCE_STAGGER_MS).toISOString(), updated_at: nowIso() })
        .where("id", "=", id)
        .execute();
      report.created++;
      continue;
    }
    if (!followed && source.paused !== 1) {
      await monitor.setPaused(source.id, true);
      report.paused++;
    } else if (followed && source.paused === 1 && source.mode !== "paused") {
      await monitor.setPaused(source.id, false);
      report.resumed++;
    }
  }
  return report;
}

export const COMICS_HUNT_MARKER = "builtin.comics-hunt.v1";

/**
 * Followed issues are searched by Hunt, as Mylar searched its Wanted list. Once any series is
 * followed, Mediarr adds one "Missing comics" Hunt campaign (five issues every ten minutes, each
 * issue at most once a day). Added once: a campaign the owner pauses or deletes stays that way.
 */
export async function ensureComicsHuntCampaign(
  db: Db,
  hunt: { createCampaign(input: { name: string; type: "missing"; domain: string }): Promise<string> }
): Promise<boolean> {
  const marker = await db.selectFrom("app_settings").select("key").where("key", "=", COMICS_HUNT_MARKER).executeTakeFirst();
  if (marker) return false;
  const followed = await db.selectFrom("comic_series").select("identity_id").where("monitored", "=", 1).executeTakeFirst();
  if (!followed) return false;
  const existing = await db
    .selectFrom("campaigns")
    .select("id")
    .where("type", "=", "missing")
    .where((eb) => eb.or([eb("domain", "=", "comics"), eb("domain", "is", null)]))
    .executeTakeFirst();
  if (!existing) await hunt.createCampaign({ name: "Missing comics", type: "missing", domain: "comics" });
  const now = nowIso();
  await db
    .insertInto("app_settings")
    .values({ key: COMICS_HUNT_MARKER, value: JSON.stringify({ at: now, created: !existing }), updated_at: now })
    .onConflict((oc) => oc.column("key").doNothing())
    .execute();
  return !existing;
}
