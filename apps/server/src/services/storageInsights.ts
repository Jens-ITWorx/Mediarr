import { sql, type Db } from "@mediarr/database";
import type { RegisteredRoot } from "@mediarr/storage";
import { videoLibraryVisibilityPredicate } from "./videoLibraryFilters.js";
import { movieWatchStates, seriesWatchStates } from "./watchState.js";

/**
 * Storage insights (FE006, FE052, FE059, FE060, FE118), read-only and local. Every figure comes from
 * the file rows Mediarr indexed, the media analysis it stored and the play states an enabled media
 * server reported. Nothing is moved, replaced or deleted, and nothing calls an external service.
 * Where a fact is not stored (how often something was played, files Mediarr never indexed) the
 * response says so instead of guessing.
 */

/** Present, privacy-visible file predicate on alias `fa` (adult scene files only inside the adult scope). */
const visibleFile = (adult: boolean) =>
  adult
    ? sql<boolean>`fa.missing_since is null`
    : sql<boolean>`fa.missing_since is null and not exists (select 1 from adult_scenes hs where hs.file_asset_id = fa.id)`;

/** Play evidence for alias `fa`: an enabled server, for the same bytes (the watch-state rule). */
const evidence = (playedOnly: boolean) => sql<boolean>`exists (
  select 1 from media_server_play_states ws
  inner join integrations wi on wi.id = ws.integration_id
  where ws.file_asset_id = fa.id and wi.enabled = 1
    and ws.file_size_bytes = fa.size_bytes
    and (ws.file_mtime = fa.mtime or (ws.file_mtime is null and fa.mtime is null))
    ${playedOnly ? sql`and ws.played = 1` : sql``}
)`;

const prefixOf = (root: string) => root.replace(/\\/g, "/").replace(/\/+$/, "") + "/";
const underPrefix = (prefix: string) =>
  sql<boolean>`substr(replace(fa.path, ${"\\"}, '/'), 1, ${prefix.length}) = ${prefix}`;

const n = (value: unknown) => {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};

export type InsightWatch = "watched" | "partial" | "unwatched" | "unknown";

export interface LargestUnwatchedRow {
  kind: "movie" | "series";
  id: string;
  title: string;
  bytes: number;
  /** "unknown" = no media server reported this title; never treated as unwatched */
  watch: Exclude<InsightWatch, "watched">;
  href: string;
}

/**
 * FE006 ordering: titles nobody watched first (zero plays: unbounded GB per view), then titles only
 * partly watched, then titles no media server knows; within a group, biggest first.
 */
export function rankUnwatched<T extends { watch: InsightWatch; bytes: number }>(
  rows: readonly T[],
  limit = 50
): T[] {
  const rank: Record<InsightWatch, number> = { unwatched: 0, partial: 1, unknown: 2, watched: 3 };
  return rows
    .filter((row) => row.watch !== "watched")
    .sort((a, b) => rank[a.watch] - rank[b.watch] || b.bytes - a.bytes)
    .slice(0, limit);
}

async function largestTitles(
  db: Db,
  adult: boolean,
  limit: number
): Promise<LargestUnwatchedRow[]> {
  const movies = await db
    .selectFrom("movies")
    .innerJoin("movie_editions as me", "me.movie_identity_id", "movies.identity_id")
    .innerJoin("movie_edition_files as mf", "mf.edition_id", "me.id")
    .innerJoin("file_assets as fa", "fa.id", "mf.file_asset_id")
    .select([
      "movies.identity_id as id",
      "movies.title as title",
      sql<number>`sum(fa.size_bytes)`.as("bytes"),
    ])
    .where("fa.missing_since", "is", null)
    .where(videoLibraryVisibilityPredicate("movie", adult))
    .groupBy(["movies.identity_id", "movies.title"])
    .orderBy(sql`sum(fa.size_bytes)`, "desc")
    .limit(limit * 4)
    .execute();
  const series = await db
    .selectFrom("series")
    .innerJoin("episodes as ep", "ep.series_identity_id", "series.identity_id")
    .innerJoin("episode_file_mappings as em", "em.episode_identity_id", "ep.identity_id")
    .innerJoin("file_assets as fa", "fa.id", "em.file_asset_id")
    .select([
      "series.identity_id as id",
      "series.title as title",
      sql<number>`sum(fa.size_bytes)`.as("bytes"),
    ])
    .where("fa.missing_since", "is", null)
    .where(videoLibraryVisibilityPredicate("series", adult))
    .groupBy(["series.identity_id", "series.title"])
    .orderBy(sql`sum(fa.size_bytes)`, "desc")
    .limit(limit * 4)
    .execute();
  const movieWatch = await movieWatchStates(
    db,
    movies.map((row) => row.id)
  );
  const seriesWatch = await seriesWatchStates(
    db,
    series.map((row) => row.id)
  );
  const rows: LargestUnwatchedRow[] = [
    ...movies.map((row) => ({
      kind: "movie" as const,
      id: row.id,
      title: row.title,
      bytes: n(row.bytes),
      watch: (movieWatch.get(row.id) ?? "unknown") as InsightWatch,
      href: `/movies/${row.id}`,
    })),
    ...series.map((row) => ({
      kind: "series" as const,
      id: row.id,
      title: row.title,
      bytes: n(row.bytes),
      watch: (seriesWatch.get(row.id)?.watchState ?? "unknown") as InsightWatch,
      href: `/series/${row.id}`,
    })),
  ].filter((row): row is LargestUnwatchedRow => row.watch !== "watched");
  return rankUnwatched(rows, limit);
}

export interface DomainYield {
  domain: string;
  files: number;
  bytes: number;
  playedFiles: number;
  playedBytes: number;
  /** files a media server knows and reports as never played */
  unplayedBytes: number;
  /** files no enabled media server reported on: unknown, never "unwatched" */
  unknownBytes: number;
}

/** FE052: share of a domain's files that were played, or null when no server reports on it. */
export function yieldShare(
  row: Pick<DomainYield, "files" | "playedFiles" | "unknownBytes" | "bytes">
): number | null {
  if (row.files === 0 || row.unknownBytes >= row.bytes) return null;
  return row.playedFiles / row.files;
}

export interface MonthGrowth {
  month: string;
  domain: string;
  bytes: number;
}

/** FE060: the last `count` calendar months (YYYY-MM), oldest first, ending with the month of `now`. */
export function lastMonths(now: Date, count = 12): string[] {
  const out: string[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    out.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
  }
  return out;
}

export interface QualityBucket {
  family: "resolution" | "hdr" | "codec" | "audio";
  label: string;
  files: number;
  bytes: number;
}

/** FE059: the buckets one analysed video file falls into (unanalysed files land in "unknown"). */
export function qualityBuckets(mediaInfo: string | null): Record<QualityBucket["family"], string> {
  type Analysed = {
    video?: {
      codec?: string | null;
      width?: number | null;
      height?: number | null;
      hdrFormats?: string[];
    } | null;
    audio?: { codec?: string | null; channels?: number | null }[];
  };
  const parse = (): Analysed | null => {
    try {
      const value = mediaInfo ? (JSON.parse(mediaInfo) as unknown) : null;
      return value && typeof value === "object" ? (value as Analysed) : null;
    } catch {
      return null;
    }
  };
  const info = parse();
  const video = info?.video ?? null;
  const width = video?.width ?? null;
  const height = video?.height ?? null;
  const resolution =
    width == null && height == null
      ? "unknown"
      : (width ?? 0) >= 3200 || (height ?? 0) >= 2000
        ? "2160p"
        : (width ?? 0) >= 1700 || (height ?? 0) >= 1000
          ? "1080p"
          : (width ?? 0) >= 1200 || (height ?? 0) >= 700
            ? "720p"
            : "sd";
  const hdrFormats = video?.hdrFormats ?? [];
  const hdr = !video
    ? "unknown"
    : hdrFormats.some((f) => /dolby|dv/i.test(f))
      ? "dv"
      : hdrFormats.length > 0
        ? "hdr"
        : "sdr";
  const rawCodec = (video?.codec ?? "").toLowerCase();
  const codec = !rawCodec
    ? "unknown"
    : /hevc|h265|x265/.test(rawCodec)
      ? "hevc"
      : /avc|h264|x264/.test(rawCodec)
        ? "h264"
        : /av1/.test(rawCodec)
          ? "av1"
          : "other";
  const audioStreams = info?.audio ?? [];
  const best = audioStreams.reduce((max, stream) => Math.max(max, stream.channels ?? 0), 0);
  const lossless = audioStreams.some((stream) =>
    /truehd|dts-hd|dts_hd|flac|pcm|mlp/i.test(stream.codec ?? "")
  );
  const audio =
    !info || audioStreams.length === 0
      ? "unknown"
      : lossless
        ? "lossless"
        : best >= 6
          ? "surround"
          : "stereo";
  return { resolution, hdr, codec, audio };
}

export interface HardlinkSummary {
  /** unique inodes with more than one link (inside or outside the library) */
  linkedFiles: number;
  /** bytes that would be used twice or more without the extra links */
  savedBytes: number;
  /** groups of same-device files with equal size and quick fingerprint but separate inodes */
  copies: { paths: string[]; bytes: number; wastedBytes: number }[];
  copiesWastedBytes: number;
  /** files without stored inode/link facts: not counted */
  unmeasuredFiles: number;
}

/** FE118: hardlink savings and probable copies from indexed facts (no filesystem access here). */
export function summarizeHardlinks(
  files: readonly {
    path: string;
    size: number;
    device: string | null;
    inode: string | null;
    links: number | null;
    quickHash: string | null;
  }[],
  limit = 50
): HardlinkSummary {
  const inodes = new Map<string, { size: number; links: number }>();
  let unmeasured = 0;
  for (const file of files) {
    if (!file.device || !file.inode || file.links == null) {
      unmeasured++;
      continue;
    }
    inodes.set(`${file.device}:${file.inode}`, { size: file.size, links: file.links });
  }
  let linkedFiles = 0;
  let savedBytes = 0;
  for (const entry of inodes.values())
    if (entry.links > 1) {
      linkedFiles++;
      savedBytes += entry.size * (entry.links - 1);
    }
  const groups = new Map<string, { paths: string[]; inodes: Set<string>; size: number }>();
  for (const file of files) {
    if (!file.device || !file.inode || !file.quickHash || file.size <= 0) continue;
    const key = `${file.device}|${file.size}|${file.quickHash}`;
    const group = groups.get(key) ?? { paths: [], inodes: new Set<string>(), size: file.size };
    if (!group.inodes.has(file.inode)) {
      group.inodes.add(file.inode);
      group.paths.push(file.path);
    }
    groups.set(key, group);
  }
  const copies = [...groups.values()]
    .filter((group) => group.inodes.size > 1)
    .map((group) => ({
      paths: group.paths.slice(0, 5),
      bytes: group.size,
      wastedBytes: group.size * (group.inodes.size - 1),
    }))
    .sort((a, b) => b.wastedBytes - a.wastedBytes);
  return {
    linkedFiles,
    savedBytes,
    copies: copies.slice(0, limit),
    copiesWastedBytes: copies.reduce((sum, group) => sum + group.wastedBytes, 0),
    unmeasuredFiles: unmeasured,
  };
}

export interface StorageInsights {
  version: 1;
  generatedAt: string;
  /** at least one enabled media server reported a play state */
  playEvidence: boolean;
  largestUnwatched: LargestUnwatchedRow[];
  yields: DomainYield[];
  growth: { months: string[]; rows: MonthGrowth[] };
  quality: {
    domain: "movie" | "series";
    buckets: QualityBucket[];
    analysed: number;
    files: number;
  }[];
  hardlinks: HardlinkSummary;
}

const FILE_SCAN_LIMIT = 200_000;
const QUALITY_PAGE = 2_000;

export async function storageInsights(deps: {
  db: Db;
  roots: RegisteredRoot[];
  adult: boolean;
  now?: Date;
}): Promise<StorageInsights> {
  const { db, adult } = deps;
  const now = deps.now ?? new Date();
  const libraries = deps.roots.filter((root) => root.kind === "library" && root.domain);

  const evidenceRow = await db
    .selectFrom("media_server_play_states as ws")
    .innerJoin("integrations as wi", "wi.id", "ws.integration_id")
    .select("ws.file_asset_id")
    .where("wi.enabled", "=", 1)
    .limit(1)
    .executeTakeFirst();

  // FE052 + FE060 per library root, attributed to the root's domain
  const months = lastMonths(now, 12);
  const since = `${months[0]}-01T00:00:00.000Z`;
  const yields = new Map<string, DomainYield>();
  const growth = new Map<string, number>();
  // Without any play evidence every file is "unknown": the per-file evidence lookups (three per file,
  // per root) are skipped instead of answering false a hundred thousand times.
  const played = evidenceRow ? evidence(true) : sql<boolean>`0 = 1`;
  const known = evidenceRow ? evidence(false) : sql<boolean>`0 = 1`;
  // AU perf: one pass over the present files feeds every library root's yield, growth and hardlink
  // facts. Each root used to scan the whole file table three times (path prefixes cannot use an
  // index), so nine roots cost 27 full scans; a file under nested roots still counts for each.
  const prefixes = libraries.map((root) => ({ domain: root.domain!, prefix: prefixOf(root.path) }));
  const linkFiles: Parameters<typeof summarizeHardlinks>[0][number][] = [];
  const linkCounts = prefixes.map(() => 0);
  if (prefixes.length > 0) {
    const files = await db
      .selectFrom("file_assets as fa")
      .select([
        "fa.path",
        "fa.size_bytes",
        "fa.discovered_at",
        "fa.device_id",
        "fa.inode",
        "fa.link_count",
        "fa.quick_hash",
        sql<number>`case when ${played} then 1 else 0 end`.as("played"),
        sql<number>`case when ${known} then 1 else 0 end`.as("known"),
      ])
      .where(visibleFile(adult))
      .where(sql<boolean>`(${sql.join(prefixes.map(({ prefix }) => underPrefix(prefix)), sql` or `)})`)
      .execute();
    for (const file of files) {
      const path = file.path.replace(/\\/g, "/");
      const size = n(file.size_bytes);
      let linked = false;
      prefixes.forEach(({ domain, prefix }, index) => {
        if (!path.startsWith(prefix)) return;
        const current = yields.get(domain) ?? {
          domain,
          files: 0,
          bytes: 0,
          playedFiles: 0,
          playedBytes: 0,
          unplayedBytes: 0,
          unknownBytes: 0,
        };
        current.files++;
        current.bytes += size;
        if (file.played) {
          current.playedFiles++;
          current.playedBytes += size;
        }
        if (!file.known) current.unknownBytes += size;
        current.unplayedBytes = current.bytes - current.playedBytes - current.unknownBytes;
        yields.set(domain, current);
        if (file.discovered_at && file.discovered_at >= since) {
          const key = `${file.discovered_at.slice(0, 7)}|${domain}`;
          growth.set(key, (growth.get(key) ?? 0) + size);
        }
        // FE118: facts of every present library file, at most FILE_SCAN_LIMIT per root
        if (linkCounts[index]! < FILE_SCAN_LIMIT) {
          linkCounts[index]!++;
          linked = true;
        }
      });
      if (linked)
        linkFiles.push({
          path: file.path,
          size,
          device: file.device_id,
          inode: file.inode,
          links: file.link_count == null ? null : n(file.link_count),
          quickHash: file.quick_hash,
        });
    }
  }
  // the yield of a domain whose roots hold no file is still listed (empty), as before
  for (const { domain } of prefixes)
    if (!yields.has(domain))
      yields.set(domain, { domain, files: 0, bytes: 0, playedFiles: 0, playedBytes: 0, unplayedBytes: 0, unknownBytes: 0 });

  // FE059: movie and episode files, bucketed from stored media analysis
  const quality: StorageInsights["quality"] = [];
  for (const domain of ["movie", "series"] as const) {
    // keyset pages keep memory bounded: media_info blobs are parsed a page at a time
    const page = (after: string) =>
      (domain === "movie"
        ? db
            .selectFrom("file_assets as fa")
            .where((eb) =>
              eb.exists(
                eb
                  .selectFrom("movie_edition_files as mf")
                  .select("mf.file_asset_id")
                  .whereRef("mf.file_asset_id", "=", "fa.id")
              )
            )
        : db
            .selectFrom("file_assets as fa")
            .where((eb) =>
              eb.exists(
                eb
                  .selectFrom("episode_file_mappings as em")
                  .select("em.file_asset_id")
                  .whereRef("em.file_asset_id", "=", "fa.id")
              )
            )
      )
        .select(["fa.id", "fa.size_bytes", "fa.media_info"])
        .where(visibleFile(adult))
        .where("fa.id", ">", after)
        .orderBy("fa.id")
        .limit(QUALITY_PAGE)
        .execute();
    const seen = new Set<string>();
    const buckets = new Map<string, QualityBucket>();
    let analysed = 0;
    let after = "";
    for (;;) {
      const files = await page(after);
      if (files.length === 0 || seen.size >= FILE_SCAN_LIMIT) break;
      after = files[files.length - 1]!.id;
      for (const file of files) {
        if (seen.has(file.id)) continue;
        seen.add(file.id);
        if (file.media_info) analysed++;
        const result = qualityBuckets(file.media_info);
        for (const family of ["resolution", "hdr", "codec", "audio"] as const) {
          const key = `${family}|${result[family]}`;
          const bucket = buckets.get(key) ?? { family, label: result[family], files: 0, bytes: 0 };
          bucket.files++;
          bucket.bytes += n(file.size_bytes);
          buckets.set(key, bucket);
        }
      }
    }
    if (seen.size > 0)
      quality.push({ domain, buckets: [...buckets.values()], analysed, files: seen.size });
  }

  return {
    version: 1,
    generatedAt: now.toISOString(),
    playEvidence: Boolean(evidenceRow),
    largestUnwatched: await largestTitles(db, adult, 50),
    yields: [...yields.values()].sort((a, b) => b.bytes - a.bytes),
    growth: {
      months,
      rows: [...growth.entries()]
        .map(([key, bytes]) => {
          const [month, domain] = key.split("|") as [string, string];
          return { month, domain, bytes };
        })
        .filter((row) => months.includes(row.month)),
    },
    quality,
    hardlinks: summarizeHardlinks(linkFiles),
  };
}
