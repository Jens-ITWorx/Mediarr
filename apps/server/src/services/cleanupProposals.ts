import { isPostgresDb, sql, type Db } from "@mediarr/database";
import type { RegisteredRoot } from "@mediarr/storage";
import { videoLibraryVisibilityPredicate } from "./videoLibraryFilters.js";
import { retentionHoldsForAssets } from "./representationRetentionControl.js";
import { recyclePrivacyScope } from "./recyclePrivacy.js";
import { z } from "zod";
import { cleanupProposalSources } from "./cleanupProposalSources.js";

const DAY = 86_400_000;
const LIMIT = 5_000;
export interface CleanupProposal {
  id: string;
  source: "watched-old" | "recycle" | "redundant-representation" | "byte-duplicate";
  title: string;
  fileAssetIds: string[];
  retainAssetIds?: string[];
  fileEstimates?: { fileAssetId: string; libraryBytes: number; potentialDiskBytes: number | null }[];
  libraryBytes: number;
  /** Indexed estimate AFTER a separately reviewed permanent purge; never immediate free space. */
  potentialDiskBytes: number | null;
  lastPlayedAt: string | null;
  review: { kind: "library-deletion"; mediaKind: "movie" | "series"; identityId: string }
    | { kind: "recycle-retention"; recycleId: string; retentionUntil: string }
    | { kind: "representation-retention"; profileId: string; fileAssetId: string }
    | { kind: "byte-duplicate-plan"; surface: "storage-audio" | "studio-generic"; planId: string; revision: string; proof: "recorded-full-sha256"; recordedAt: string };
}
const sourceCursor = z.string().max(1024).nullable();
const cursorSchema = z.object({ watched: sourceCursor, recycle: sourceCursor, representation: sourceCursor, duplicate: sourceCursor }).strict();
const normalize = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
const contained = (file: string, root: string) => {
  const p = normalize(file), r = normalize(root);
  if (p.split("/").some(segment => segment === "." || segment === "..")) return false;
  return p.startsWith(r === "/" ? "/" : `${r}/`);
};
const positive = (value: unknown): number | null => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
};
const date = (value: string | null) => value === null ? NaN : Date.parse(value);

/** FE003/005: advisory evidence only. IDs and selection confer NO deletion or ownership authority. */
export async function cleanupProposals(deps: {
  db: Db; roots: RegisteredRoot[]; adult: boolean; adultRoot: string | null;
  rootId?: string; targetBytes?: number; olderThanDays?: number; now?: Date; cursor?: string;
  selectedIds?: readonly string[]; watchedOnly?: boolean;
  parentIds?: readonly string[];
}) {
  const now = deps.now ?? new Date();
  if (!Number.isFinite(now.getTime())) throw new Error("Invalid proposal time");
  const olderThanDays = deps.olderThanDays ?? 180;
  if (!Number.isSafeInteger(olderThanDays) || olderThanDays < 30 || olderThanDays > 3650)
    throw new Error("Invalid proposal age");
  if (deps.targetBytes !== undefined && (!Number.isSafeInteger(deps.targetBytes) || deps.targetBytes < 1))
    throw new Error("Invalid target size");
  if (deps.selectedIds && (deps.selectedIds.length > 100 || deps.selectedIds.some(id => id.length > 512))) throw new Error("Invalid proposal selection");
  let cursor = { watched: "", recycle: "", representation: "", duplicate: "" } as z.infer<typeof cursorSchema>;
  if (deps.cursor) {
    try { if (deps.cursor.length > 8192) throw new Error(); cursor = cursorSchema.parse(JSON.parse(Buffer.from(deps.cursor, "base64url").toString("utf8"))); }
    catch { throw new Error("Invalid cleanup cursor"); }
  }
  const next = { watched: null, recycle: null, representation: null, duplicate: null } as z.infer<typeof cursorSchema>;
  const skippedParents: string[] = [];
  const roots = deps.roots.filter(root => root.kind === "library" && (!deps.rootId || root.id === deps.rootId));
  if (deps.rootId && roots.length === 0) throw new Error("Unknown visible library root");
  const read = async (db: Db) => {
    // Include representation-only mappings, and collapse repeated episode/edition mappings first.
    const mappings = sql`(
      select e.movie_identity_id parent_id, 'movie' media_kind, f.file_asset_id from movie_editions e join movie_edition_files f on f.edition_id=e.id
      union select e.movie_identity_id, 'movie', f.file_asset_id from movie_editions e join movie_representations r on r.edition_id=e.id join movie_representation_files f on f.representation_id=r.id
      union select e.series_identity_id, 'series', f.file_asset_id from episodes e join episode_file_mappings f on f.episode_identity_id=e.identity_id
      union select e.series_identity_id, 'series', f.file_asset_id from episodes e join episode_representations r on r.episode_identity_id=e.identity_id join episode_representation_files f on f.representation_id=r.id
    )`;
    const result = await sql<{
      parent_id: string; media_kind: "movie" | "series"; title: string; id: string; path: string;
      size_bytes: number; mtime: string | null; link_count: number | null; post_processing_until: string | null;
    }>`select m.parent_id, m.media_kind, coalesce(movies.title, series.title) title,
      fa.id, fa.path, fa.size_bytes, fa.mtime, fa.link_count, fa.post_processing_until
      from ${mappings} m join file_assets fa on fa.id=m.file_asset_id
      left join movies on m.media_kind='movie' and movies.identity_id=m.parent_id
      left join series on m.media_kind='series' and series.identity_id=m.parent_id
      where fa.missing_since is null and ${Number(cursor.watched !== null)}=1 and m.media_kind||':'||m.parent_id>${cursor.watched ?? ""}
      ${deps.parentIds?.length ? sql`and m.media_kind||':'||m.parent_id in (${sql.join(deps.parentIds.slice(0, 50))})` : sql``} and (
        (m.media_kind='movie' and ${videoLibraryVisibilityPredicate("movie", deps.adult)}) or
        (m.media_kind='series' and ${videoLibraryVisibilityPredicate("series", deps.adult)}))
      order by m.media_kind, m.parent_id, fa.id limit ${LIMIT + 1}`.execute(db);
    const rawRows = result.rows;
    const rawKeys = [...new Set(rawRows.map(row => `${row.media_kind}:${row.parent_id}`))];
    const completeKeys = rawRows.length > LIMIT ? rawKeys.slice(0, -1) : rawKeys;
    const pageKeys = completeKeys.slice(0, 50);
    if (rawRows.length > LIMIT && !pageKeys.length) {
      // One oversized title cannot prevent all following titles from ever being considered.
      skippedParents.push(rawKeys[0]!); next.watched = rawKeys[0]!;
    } else if (rawRows.length > LIMIT || completeKeys.length > 50) next.watched = pageKeys.at(-1) ?? null;
    const included = new Set(pageKeys);
    const pageRows = rawRows.filter(row => included.has(`${row.media_kind}:${row.parent_id}`));
    let truncated = next.watched !== null || skippedParents.length > 0;
    const candidates: CleanupProposal[] = [];
    // A partial catalogue cannot establish a title's COMPLETE file set: offer none from that scan.
    if (pageRows.length) {
      const ids = [...new Set(pageRows.map(row => row.id))];
      const states = new Map<string, { played: number; last: string | null; observed: string; current: boolean | number | string }[]>();
      const holds = new Set<string>();
      let evidenceTruncated = false;
      let evidenceRows = 0;
      for (let offset = 0; offset < ids.length; offset += 400) {
        const chunk = ids.slice(offset, offset + 400);
        for (const id of (await retentionHoldsForAssets(db, chunk, now)).keys()) holds.add(id);
        const rows = await db.selectFrom("media_server_play_states as ws")
          .innerJoin("integrations as wi", "wi.id", "ws.integration_id")
          .innerJoin("file_assets as fa", "fa.id", "ws.file_asset_id")
          .select(["fa.id", "ws.played", "ws.last_played_at as last", "ws.observed_at as observed",
            sql<boolean | number | string>`case when ws.file_size_bytes = fa.size_bytes and (ws.file_mtime = fa.mtime or (ws.file_mtime is null and fa.mtime is null)) then 1 else 0 end`.as("current")])
          .where("fa.id", "in", chunk).where("wi.enabled", "=", 1)
          .limit(LIMIT - evidenceRows + 1).execute();
        evidenceRows += rows.length;
        if (evidenceRows > LIMIT) { evidenceTruncated = true; break; }
        for (const row of rows) { const file = states.get(row.id) ?? []; file.push(row); states.set(row.id, file); }
      }
      const groups = new Map<string, typeof pageRows>();
      for (const row of pageRows) {
        const key = `${row.media_kind}:${row.parent_id}`;
        const group = groups.get(key) ?? []; group.push(row); groups.set(key, group);
      }
      if (!evidenceTruncated) for (const [key, files] of groups) {
        const eligible = files.every(file => roots.some(root => contained(file.path, root.path)) &&
          !(!deps.adult && deps.adultRoot && contained(file.path, deps.adultRoot)) && positive(file.size_bytes) !== null &&
          !holds.has(file.id) && (file.post_processing_until === null || date(file.post_processing_until) <= now.getTime()) && Number.isFinite(date(file.mtime)) &&
          (states.get(file.id)?.length ?? 0) > 0 && states.get(file.id)!.every(state =>
            [true, 1, "1"].includes(state.current) && state.played === 1 && Number.isFinite(date(state.last)) && date(state.last) <= now.getTime() - olderThanDays * DAY &&
            Number.isFinite(date(state.observed)) && date(state.observed) >= now.getTime() - 14 * DAY && date(state.observed) <= now.getTime()));
        if (!eligible) continue;
        const last = files.flatMap(file => states.get(file.id)!.map(state => state.last!)).sort((a, b) => date(b) - date(a))[0]!;
        const libraryBytes = files.reduce((sum, file) => sum + Number(file.size_bytes), 0);
        if (!Number.isSafeInteger(libraryBytes)) continue;
        candidates.push({ id: key, source: "watched-old", title: files[0]!.title,
          fileAssetIds: files.map(file => file.id), libraryBytes,
          potentialDiskBytes: files.every(file => file.link_count === 1) ? libraryBytes : null,
          fileEstimates: files.map(file => ({ fileAssetId: file.id, libraryBytes: Number(file.size_bytes), potentialDiskBytes: file.link_count === 1 ? Number(file.size_bytes) : null })),
          lastPlayedAt: last, review: { kind: "library-deletion", mediaKind: files[0]!.media_kind, identityId: files[0]!.parent_id } });
      }
      if (evidenceTruncated) { truncated = true; skippedParents.push(...pageKeys); }
    }
    if (!deps.watchedOnly) {
    const recycled = await db.selectFrom("recycle_items").select(["id", "original_path", "size_bytes", "retention_until"])
      .where("restored_at", "is", null).where("purged_at", "is", null)
      .where(sql<boolean>`${Number(cursor.recycle !== null)}=1`).where("id", ">", cursor.recycle ?? "")
      .orderBy("id").limit(201).execute();
    for (const item of recycled.slice(0, 200)) {
      if (!positive(item.size_bytes) || !roots.some(root => contained(item.original_path, root.path)) ||
        !deps.adult && deps.adultRoot && contained(item.original_path, deps.adultRoot)) continue;
      const scope = await recyclePrivacyScope(db, item.id, deps.adultRoot);
      if (scope !== "public" && !(scope === "adult" && deps.adult)) continue;
      candidates.push({ id: `recycle:${item.id}`, source: "recycle", title: "Recycled library file", fileAssetIds: [],
        libraryBytes: Number(item.size_bytes), potentialDiskBytes: null, lastPlayedAt: null,
        review: { kind: "recycle-retention", recycleId: item.id, retentionUntil: item.retention_until } });
    }
    next.recycle = recycled.length > 200 ? recycled[199]!.id : null;
    const extra = await cleanupProposalSources({ db, roots,
      privateRoots: deps.adultRoot ? [{ id: "private", path: deps.adultRoot, kind: "library", domain: "adult", writable: false }] : [],
      adult: deps.adult, now,
      ...(cursor.representation === null ? { representationAfter: "\uffff" } : { representationAfter: cursor.representation }),
      ...(cursor.duplicate === null ? { duplicateAfter: "\uffff" } : { duplicateAfter: cursor.duplicate }),
    });
    candidates.push(...extra.candidates); next.representation = extra.representationAfter; next.duplicate = extra.duplicateAfter;
    }
    return finish(candidates, truncated || Object.values(next).some(value => value !== null));
  };
  function finish(candidates: CleanupProposal[], truncated: boolean) {
    const rank: Record<CleanupProposal["source"], number> = { recycle: 0, "byte-duplicate": 1, "redundant-representation": 2, "watched-old": 3 };
    candidates.sort((a, b) => rank[a.source] - rank[b.source] || b.libraryBytes - a.libraryBytes || a.id.localeCompare(b.id));
    const selected: string[] = [], used = new Set<string>(), retained = new Set<string>(), blockedIds: string[] = [];
    let selectedLibraryBytes = 0, selectedPotentialDiskBytes = 0;
    const wanted = deps.selectedIds ? new Set(deps.selectedIds) : null;
    if (wanted || deps.targetBytes) for (const candidate of candidates) {
      if (wanted ? !wanted.has(candidate.id) : deps.targetBytes && selectedPotentialDiskBytes >= deps.targetBytes) continue;
      // Unknown physical yield is not proof of meeting a disk-space target.
      if (!wanted && candidate.potentialDiskBytes === null) continue;
      if (candidate.fileAssetIds.some(id => retained.has(id)) || candidate.retainAssetIds?.some(id => used.has(id))) { blockedIds.push(candidate.id); continue; }
      const estimates = candidate.fileEstimates ?? [{ fileAssetId: candidate.id, libraryBytes: candidate.libraryBytes, potentialDiskBytes: candidate.potentialDiskBytes }];
      const fresh = estimates.filter(file => !used.has(file.fileAssetId));
      const library = fresh.reduce((sum, file) => sum + file.libraryBytes, 0), disk = fresh.reduce((sum, file) => sum + (file.potentialDiskBytes ?? 0), 0);
      if (!Number.isSafeInteger(selectedLibraryBytes + library) || !Number.isSafeInteger(selectedPotentialDiskBytes + disk)) { blockedIds.push(candidate.id); continue; }
      selected.push(candidate.id); estimates.forEach(file => used.add(file.fileAssetId)); candidate.retainAssetIds?.forEach(id => retained.add(id));
      selectedLibraryBytes += library; selectedPotentialDiskBytes += disk;
    }
    return { version: 1 as const, generatedAt: now.toISOString(), olderThanDays, evidenceMaxAgeDays: 14,
      rootId: deps.rootId ?? null, targetBytes: deps.targetBytes ?? null, truncated, candidates, skippedParents,
      nextCursor: Object.values(next).some(value => value !== null) ? Buffer.from(JSON.stringify(next)).toString("base64url") : null,
      selection: { ids: selected, libraryBytes: selectedLibraryBytes, potentialDiskBytes: selectedPotentialDiskBytes,
        blockedIds, unavailableIds: deps.selectedIds?.filter(id => !candidates.some(candidate => candidate.id === id)) ?? [],
        targetCoveredByEstimate: deps.targetBytes ? selectedPotentialDiskBytes >= deps.targetBytes : false },
      immediateFreedBytes: 0, requiresFreshReview: true as const,
      limitations: ["Recycling does not free disk space; permanent purge is separate and subject to retention and ownership checks.",
        "Watch evidence covers only recorded states from enabled integrations, not every household member or every media server.",
        "Disk figures are indexed estimates, not live filesystem or ownership proof. Unknown hardlink yield is excluded from the target estimate.",
        "Representation retirement and recorded full-byte duplicate plans still require their dedicated fresh review and execution proof; a retained ID is never authority.",
        "Duplicate equality is captured full-SHA256 evidence, not a new byte comparison; current hash revalidation is mandatory before any effect.",
        "Selection applies to this current page. Larger collections continue with nextCursor; oversized individual titles are explicitly skipped."] };
  }
  if (deps.db.isTransaction) return read(deps.db);
  const tx = deps.db.transaction();
  return (isPostgresDb(deps.db) ? tx.setIsolationLevel("repeatable read") : tx).execute(read);
}
