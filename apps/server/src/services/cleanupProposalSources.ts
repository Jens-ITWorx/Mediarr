import { createHash } from "node:crypto";
import { sql, type Db } from "@mediarr/database";
import type { RegisteredRoot, MusicDedupPlan } from "@mediarr/storage";
import { mentionsAdultText } from "./adultScope.js";
import { videoLibraryVisibilityPredicate } from "./videoLibraryFilters.js";
import { resolveRepresentationRetentionCandidate } from "./representationLifecycle.js";
import { retentionHoldsForAssets } from "./representationRetentionControl.js";
import type { CleanupProposal } from "./cleanupProposals.js";

const PAGE = 50;
const inside = (file: string, root: string) => {
  const normalize = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  const p = normalize(file), r = normalize(root);
  return !p.split("/").some(segment => segment === "." || segment === "..") && p.startsWith(r === "/" ? "/" : `${r}/`);
};
async function hidden(db: Db, roots: RegisteredRoot[], ids: string[], correlations: string[], evidence: unknown) {
  if (roots.some(root => mentionsAdultText(evidence, root.path))) return true;
  if (await db.selectFrom("adult_scenes").select("file_asset_id").where("file_asset_id", "in", ids).limit(1).executeTakeFirst()) return true;
  return !!await db.selectFrom("privacy_correlations").select("correlation_id").where("correlation_id", "in", correlations).limit(1).executeTakeFirst();
}
export async function cleanupProposalSources(input: {
  db: Db; roots: RegisteredRoot[]; privateRoots: RegisteredRoot[]; adult: boolean; now: Date;
  representationAfter?: string; duplicateAfter?: string;
}) {
  const { db, roots, now } = input;
  const candidates: CleanupProposal[] = [];
  // Exact single-file resolvers enforce profile membership, grace, holds and lifecycle conditions.
  // Fifty seeds per request, never the unbounded all-profile forecast.
  const seeds = await sql<{ file_id: string; profile_id: string; seed_key: string }>`
    select distinct fa.id file_id,coalesce(movies.representation_profile_id,p.id) profile_id,fa.id||':'||coalesce(movies.representation_profile_id,p.id) seed_key
    from movie_representation_files f join file_assets fa on fa.id=f.file_asset_id join movie_representations r on r.id=f.representation_id
    join movie_editions e on e.id=r.edition_id join movies on movies.identity_id=e.movie_identity_id
    left join representation_profiles p on p.domain='movie' and p.is_default=1
    where fa.missing_since is null and coalesce(movies.representation_profile_id,p.id) is not null and ${videoLibraryVisibilityPredicate("movie", input.adult)}
      and fa.id||':'||coalesce(movies.representation_profile_id,p.id)>${input.representationAfter ?? ""}
    union select distinct fa.id,coalesce(series.representation_profile_id,p.id),fa.id||':'||coalesce(series.representation_profile_id,p.id)
    from episode_representation_files f join file_assets fa on fa.id=f.file_asset_id join episode_representations r on r.id=f.representation_id
    join episodes e on e.identity_id=r.episode_identity_id join series on series.identity_id=e.series_identity_id
    left join representation_profiles p on p.domain='series' and p.is_default=1
    where fa.missing_since is null and coalesce(series.representation_profile_id,p.id) is not null and ${videoLibraryVisibilityPredicate("series", input.adult)}
      and fa.id||':'||coalesce(series.representation_profile_id,p.id)>${input.representationAfter ?? ""}
    order by seed_key limit ${PAGE + 1}`.execute(db);
  for (const seed of seeds.rows.slice(0, PAGE)) {
    const current = await resolveRepresentationRetentionCandidate(db, seed.profile_id, seed.file_id, now);
    if (!current || !roots.some(root => inside(current.path, root.path))) continue;
    const alternative = current.kind === "movie"
      ? await sql<{ id: string }>`select fa.id from movie_representations r join movie_representation_files f on f.representation_id=r.id join file_assets fa on fa.id=f.file_asset_id
        where r.edition_id=(select edition_id from movie_representations where id=${current.representationId}) and r.id<>${current.representationId}
          and r.status='filled' and fa.missing_since is null and fa.post_processing_until is null and fa.id<>${seed.file_id}
          and (select count(*) from movie_representation_files f2 join file_assets a2 on a2.id=f2.file_asset_id where f2.representation_id=r.id and a2.missing_since is null)=1 order by fa.id limit 1`.execute(db)
      : await sql<{ id: string }>`select fa.id from episode_representations r join episode_representation_files f on f.representation_id=r.id join file_assets fa on fa.id=f.file_asset_id
        where r.episode_identity_id=${current.identityId} and r.id<>${current.representationId}
          and r.status='filled' and fa.missing_since is null and fa.post_processing_until is null and fa.id<>${seed.file_id}
          and (select count(*) from episode_representation_files f2 join file_assets a2 on a2.id=f2.file_asset_id where f2.representation_id=r.id and a2.missing_since is null)=1 order by fa.id limit 1`.execute(db);
    const retainedId = alternative.rows[0]?.id;
    if (!retainedId) continue; // A policy-expired only copy is not a redundant representation.
    if (!input.adult && await hidden(db, input.privateRoots, [seed.file_id], [seed.file_id], current)) continue;
    const file = await db.selectFrom("file_assets").select(["link_count", "size_bytes"]).where("id", "=", seed.file_id).executeTakeFirst();
    if (!file || !Number.isSafeInteger(Number(file.size_bytes)) || Number(file.size_bytes) <= 0) continue;
    candidates.push({ id: `representation:${seed.seed_key}`, source: "redundant-representation", title: current.itemLabel,
      fileAssetIds: [seed.file_id], retainAssetIds: [retainedId], libraryBytes: Number(file.size_bytes), potentialDiskBytes: file.link_count === 1 ? Number(file.size_bytes) : null,
      lastPlayedAt: null, review: { kind: "representation-retention", profileId: seed.profile_id, fileAssetId: seed.file_id },
      fileEstimates: [{ fileAssetId: seed.file_id, libraryBytes: Number(file.size_bytes), potentialDiskBytes: file.link_count === 1 ? Number(file.size_bytes) : null }] });
  }

  const plans = await db.selectFrom("import_plans").select(["id", "correlation_id", "created_at", "op_count",
    sql<string>`case when length(plan)<=262144 then plan else '{}' end`.as("plan")])
    .where("status", "=", "planned").where("id", ">", input.duplicateAfter ?? "")
    .where(eb => eb.or([eb("correlation_id", "like", "integrity-duplicate-remediation:%"), eb("correlation_id", "like", "integrity-generic-duplicate-remediation:%")]))
    .orderBy("id").limit(PAGE + 1).execute();
  for (const row of plans.slice(0, PAGE)) {
    let plan: MusicDedupPlan;
    try {
      plan = JSON.parse(row.plan);
      const { revision, ...payload } = plan;
      if (row.op_count !== 3 || plan.kind !== "music-dedup" || ![1, 2].includes(plan.version) || plan.id !== row.id ||
        !/^[a-f0-9]{64}$/.test(plan.sha256) || revision !== createHash("sha256").update(JSON.stringify(payload)).digest("hex") ||
        plan.canonical.assetId === plan.duplicate.assetId || plan.canonical.identity.inode === plan.duplicate.identity.inode && plan.canonical.identity.deviceId === plan.duplicate.identity.deviceId) continue;
    } catch { continue; }
    const pair = [plan.canonical, plan.duplicate];
    if (!roots.some(root => inside(plan.duplicate.path, root.path))) continue;
    if (!input.adult && await hidden(db, input.privateRoots, pair.map(file => file.assetId), [row.id, row.correlation_id ?? ""], plan)) continue;
    const holds = await retentionHoldsForAssets(db, pair.map(file => file.assetId), now);
    if (holds.size) continue;
    const files = await db.selectFrom("file_assets").select(["id", "path", "device_id", "inode", "size_bytes", "link_count", "missing_since", "post_processing_until"])
      .where("id", "in", pair.map(file => file.assetId)).execute();
    if (!pair.every(snapshot => files.some(file => file.id === snapshot.assetId && file.path === snapshot.path && file.missing_since === null &&
      file.device_id === snapshot.identity.deviceId && file.inode === snapshot.identity.inode && Number(file.size_bytes) === snapshot.identity.sizeBytes &&
      snapshot.identity.type === "file" && file.post_processing_until === null))) continue;
    const size = Number(plan.duplicate.identity.sizeBytes), duplicate = files.find(file => file.id === plan.duplicate.assetId)!;
    if (!Number.isSafeInteger(size) || size <= 0 || size !== plan.canonical.identity.sizeBytes) continue;
    // Full-byte proof was captured by the canonical executor; current re-hash stays mandatory at review/execute.
    candidates.push({ id: `duplicate:${row.id}`, source: "byte-duplicate", title: "Recorded byte-identical copy",
      fileAssetIds: [plan.duplicate.assetId], retainAssetIds: [plan.canonical.assetId], libraryBytes: size,
      potentialDiskBytes: duplicate.link_count === 1 ? size : null, lastPlayedAt: null,
      fileEstimates: [{ fileAssetId: plan.duplicate.assetId, libraryBytes: size, potentialDiskBytes: duplicate.link_count === 1 ? size : null }],
      review: { kind: "byte-duplicate-plan", surface: row.correlation_id.startsWith("integrity-generic-duplicate-remediation:") ? "studio-generic" : "storage-audio",
        planId: row.id, revision: plan.revision, proof: "recorded-full-sha256", recordedAt: row.created_at } });
  }
  return { candidates,
    representationAfter: seeds.rows.length > PAGE ? seeds.rows[PAGE - 1]!.seed_key : null,
    duplicateAfter: plans.length > PAGE ? plans[PAGE - 1]!.id : null };
}
