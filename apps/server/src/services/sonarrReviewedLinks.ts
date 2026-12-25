import path from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db, type FileAssetsTable } from "@mediarr/database";
import { FileAssetRepository, IdentityRepository, SeriesRepository } from "@mediarr/domain";
import type {
  DonorFile,
  DonorFileSnapshot,
  SonarrEpisodeLink,
  StatResult,
} from "@mediarr/migration";

type Probe = (path: string) => Promise<StatResult | null>;
type Target = {
  identityId: string | null;
  native: SonarrEpisodeLink;
  local: { season: number; episode: number } | null;
};
type ReviewedFile = {
  file: DonorFile;
  seriesId: string;
  assetId: string | null;
  targets: Target[];
  evidence: StatResult;
};

type ReviewedMetadataRefresh = {
  file: DonorFile;
  seriesId: string;
  targets: Target[];
  before: FileAssetsTable;
  evidence: StatResult;
  stalePhysical: StalePhysicalAsset[];
  rootPrefixes: string[];
};

type StalePhysicalAsset = { id: string; path: string; missing_since: string | null };

export type SonarrLinkPlan = {
  files: ReviewedFile[];
  metadataRefreshes: ReviewedMetadataRefresh[];
  held: { path: string; reason: string; detail?: string }[];
  retained?: Set<string>;
};

function conflict(message: string): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}

const coordinate = (series: string, season: number, episode: number) =>
  [series, season, episode].join("/");

export const sonarrEpisodeTitleKey = (title: string | null) =>
  title
    ?.normalize("NFKC")
    .toLowerCase()
    .replace(/\s+&\s+/g, " and ")
    .replace(/[^\p{L}\p{N}]/gu, "") || null;

/** What the source says a file holds, in a stable form to compare a settled decision with. */
export const sourceEpisodeKey = (file: DonorFileSnapshot["files"][number]) =>
  JSON.stringify((file.sonarrEpisodeLinks ?? [])
    .map((native) => native.tvdbId ? String(native.tvdbId) : `s${native.season}e${native.episode}`).sort());

export async function isMissingSonarrFile(filePath: string, rootPrefixes: string[]) {
  if (!path.posix.isAbsolute(filePath) || path.posix.normalize(filePath) !== filePath ||
      !rootPrefixes.some((root) => root !== "/" && filePath.startsWith(root))) return false;
  const parent = path.posix.dirname(filePath);
  if (await realpath(parent).catch(() => null) !== parent) return false;
  try {
    await lstat(filePath);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

export async function reviewSonarrReplacement(
  db: Db,
  before: FileAssetsTable,
  file: DonorFile,
  evidence: StatResult | null,
  rootPrefixes: string[],
  isMissing = isMissingSonarrFile,
): Promise<{ status: "ready"; stalePhysical: StalePhysicalAsset[] } | {
  status: "unchanged" | "unavailable" | "evidence-unverified" | "replacement-unverified";
}> {
  if (!evidence || before.missing_since !== null || before.post_processing_until !== null)
    return { status: "unavailable" };
  if (file.sizeBytes <= 0 || file.sizeBytes !== evidence.sizeBytes ||
      !before.device_id || before.device_id !== evidence.deviceId ||
      !before.inode || !evidence.inode || !before.mtime || !evidence.mtime ||
      !Number.isSafeInteger(evidence.linkCount) || (evidence.linkCount ?? 0) < 1)
    return { status: "evidence-unverified" };
  const sameSize = Number(before.size_bytes) === evidence.sizeBytes;
  const sameInode = before.inode === evidence.inode;
  if (sameSize && sameInode && before.mtime === evidence.mtime) return { status: "unchanged" };
  if (sameSize || sameInode || before.import_revision !== null)
    return { status: "replacement-unverified" };

  const stalePhysical = await db.selectFrom("file_assets").select(["id", "path", "missing_since"])
    .where("id", "!=", before.id).where("device_id", "=", evidence.deviceId)
    .where("inode", "=", evidence.inode).orderBy("id").execute();
  if (stalePhysical.length && evidence.linkCount !== 1) return { status: "replacement-unverified" };
  for (const duplicate of stalePhysical) {
    if (!duplicate.missing_since || !await isMissing(duplicate.path, rootPrefixes))
      return { status: "replacement-unverified" };
  }
  return { status: "ready", stalePhysical };
}

export async function planSonarrLinks(
  db: Db,
  snapshot: DonorFileSnapshot,
  probe: Probe,
  refreshMetadataPaths: readonly string[] = [],
  verifyRetained = false,
  providerOwners?: ReadonlyMap<number, string>,
): Promise<SonarrLinkPlan> {
  const selectedPaths = new Set(refreshMetadataPaths);
  const refreshOnly = selectedPaths.size > 0;
  const [
    roots,
    owners,
    episodes,
    aliases,
    seasons,
    assets,
    links,
    representationLinks,
    movieLinks,
    movieRepresentations,
    episodeOrders,
    refreshAssets,
    seriesAssignments,
    decisions,
  ] = await Promise.all([
    db
      .selectFrom("root_folders")
      .select("path")
      .where("domain", "in", ["series", "anime"])
      .execute(),
    db
      .selectFrom("external_aliases as alias")
      .innerJoin("series", "series.identity_id", "alias.identity_id")
      .select(["alias.value", "alias.identity_id"])
      .where("provider", "=", "tvdb")
      .where("namespace", "=", "series")
      .where("alias.confidence", ">=", 0.9)
      .where("alias.verified_at", "is not", null)
      .execute(),
    db
      .selectFrom("episodes")
      .select([
        "identity_id",
        "series_identity_id",
        "season_number",
        "episode_number",
        "title",
        "air_date",
      ])
      .execute(),
    db
      .selectFrom("external_aliases")
      .select(["identity_id", "value", "confidence", "verified_at"])
      .where("provider", "=", "tvdb")
      .where("namespace", "=", "episode")
      .execute(),
    db.selectFrom("seasons").select(["series_identity_id", "season_number"]).execute(),
    db
      .selectFrom("file_assets")
      .select(["id", "path", "missing_since", "size_bytes", "device_id", "inode", "mtime", "post_processing_until"])
      .execute(),
    db
      .selectFrom("episode_file_mappings")
      .select(["file_asset_id", "episode_identity_id"])
      .execute(),
    db
      .selectFrom("episode_representation_files as f")
      .innerJoin("episode_representations as r", "r.id", "f.representation_id")
      .select(["f.file_asset_id", "r.episode_identity_id"])
      .execute(),
    db.selectFrom("movie_edition_files").select("file_asset_id").execute(),
    db.selectFrom("movie_representation_files").select("file_asset_id").execute(),
    db.selectFrom("series_episode_order_selections").select("series_identity_id").execute(),
    refreshOnly
      ? db.selectFrom("file_assets").selectAll().where("path", "in", [...selectedPaths]).execute()
      : [],
    verifyRetained
      ? db.selectFrom("series_file_assignments").select(["file_asset_id", "series_identity_id"]).execute()
      : [],
    refreshOnly
      ? []
      : db.selectFrom("source_link_decisions").selectAll().where("source_app", "=", "sonarr").execute(),
  ]);
  const allowedRoots = roots.map((r) => r.path.replace(/\\/g, "/").replace(/\/$/, "") + "/");
  const nativeOwners = Map.groupBy(owners, (owner) => owner.value);
  const byCoordinate = Map.groupBy(episodes, (e) =>
    coordinate(e.series_identity_id, e.season_number, e.episode_number)
  );
  const byEpisode = Map.groupBy(episodes, (e) => e.series_identity_id);
  const catalogById = new Map(episodes.map((e) => [e.identity_id, e]));
  const catalogByContent = Map.groupBy(episodes, (e) =>
    JSON.stringify([e.series_identity_id, sonarrEpisodeTitleKey(e.title), e.air_date?.slice(0, 10)])
  );
  const aliasesByValue = Map.groupBy(aliases, (a) => a.value);
  const aliasesByEpisode = Map.groupBy(aliases, (a) => a.identity_id);
  const existingSeasons = new Set(
    seasons.map((s) => coordinate(s.series_identity_id, s.season_number, 0))
  );
  const assetsByPath = Map.groupBy(assets, (row) => row.path.replace(/\\/g, "/"));
  const linksByAsset = Map.groupBy(links, (row) => row.file_asset_id);
  const ownershipByAsset = Map.groupBy(
    [...links, ...representationLinks],
    (row) => row.file_asset_id
  );
  const movieAssets = new Set(
    [...movieLinks, ...movieRepresentations].map((row) => row.file_asset_id)
  );
  const selectedOrders = new Set(episodeOrders.map((row) => row.series_identity_id));
  const explicitSeriesOwners = new Map(seriesAssignments.map(row => [row.file_asset_id, row.series_identity_id]));
  const decisionsByPath = new Map(decisions.map((row) => [row.path, row]));
  const donorPaths = Map.groupBy(snapshot.files, (file) => file.donorPath);
  const refreshAssetsByPath = new Map(refreshAssets.map((asset) => [asset.path, asset]));
  const claims = snapshot.files.flatMap((file) =>
    (file.sonarrEpisodeLinks ?? []).map((native) => ({
      key: coordinate(file.externalId, native.season, native.episode),
      tvdbId: native.tvdbId,
    }))
  );
  const byNativeCoordinate = Map.groupBy(claims, (row) => row.key);
  const byNativeId = Map.groupBy(
    claims.filter((row) => row.tvdbId),
    (row) => row.tvdbId
  );
  const retained = new Set<string>();
  const { files, metadataRefreshes, held }: SonarrLinkPlan = { files: [], metadataRefreshes: [], held: [] };
  for (const selectedPath of selectedPaths) {
    if (!donorPaths.has(selectedPath))
      held.push({ path: selectedPath, reason: "metadata-donor-path-not-found" });
  }
  for (const file of [...snapshot.files].sort((a, b) => a.donorPath.localeCompare(b.donorPath))) {
    const filePath = file.donorPath;
    if (refreshOnly && !selectedPaths.has(filePath)) continue;
    const hold = (reason: string) => {
      held.push({ path: filePath, reason });
    };
    const [owner, otherOwner] = nativeOwners.get(file.externalId) ?? [];
    if (
      !owner ||
      otherOwner ||
      donorPaths.get(filePath)?.length !== 1 ||
      file.domain !== "episode" ||
      !path.isAbsolute(filePath) ||
      path.posix.normalize(filePath) !== filePath ||
      !allowedRoots.some((root) => root !== "/" && filePath.startsWith(root))
    ) {
      hold("ambiguous-series-or-path");
      continue;
    }
    const seriesId = owner.identity_id;
    const [asset, duplicateAsset] = assetsByPath.get(filePath) ?? [];
    if (duplicateAsset) {
      hold("ambiguous-local-file-path");
      continue;
    }
    const existing = asset ? (linksByAsset.get(asset.id) ?? []) : [];
    const nativeLinks = file.sonarrEpisodeLinks ?? [];
    // An administrator settled this file. That stands until the source, the file or its links change.
    const decision = decisionsByPath.get(filePath);
    if (decision && decision.source_episodes === sourceEpisodeKey(file) &&
        Number(decision.size_bytes) === file.sizeBytes && !(asset && movieAssets.has(asset.id)) &&
        !asset?.missing_since && !asset?.post_processing_until &&
        (!asset || Number(asset.size_bytes) === file.sizeBytes) &&
        decision.episode_ids === JSON.stringify([...new Set(
          (asset ? (ownershipByAsset.get(asset.id) ?? []) : []).map((row) => row.episode_identity_id))].sort()) &&
        (await probe(filePath))?.sizeBytes === file.sizeBytes) {
      retained.add(filePath);
      continue;
    }
    if (!nativeLinks.length) {
      hold("donor-episode-unassigned");
      continue;
    }
    const targets: Target[] = [];
    let exactRefreshOwners = true;
    for (const native of nativeLinks) {
      if (
        !Number.isSafeInteger(native.season) ||
        native.season < 0 ||
        !Number.isSafeInteger(native.episode) ||
        native.episode < 1
      )
        break;
      const [current, collision] =
        byCoordinate.get(coordinate(seriesId, native.season, native.episode)) ?? [];
      const holders = native.tvdbId ? (aliasesByValue.get(String(native.tvdbId)) ?? []) : [];
      if (
        collision ||
        holders.length > 1 ||
        byNativeCoordinate.get(coordinate(file.externalId, native.season, native.episode))
          ?.length !== 1 ||
        (native.tvdbId && byNativeId.get(native.tvdbId)?.length !== 1)
      )
        break;
      const claimed = holders[0] ? catalogById.get(holders[0].identity_id) : undefined;
      if (holders.length && claimed?.series_identity_id !== seriesId) break;
      const localName = sonarrEpisodeTitleKey(current?.title ?? null),
        donorName = sonarrEpisodeTitleKey(native.title);
      const localDate = current?.air_date?.slice(0, 10),
        donorDate = native.airDate;
      const placeholder = /^(?:(?:episode|aflevering)\d+|tba|tbd|unknown)$/.test(donorName ?? "");
      const sameContent =
        donorName && donorDate && !placeholder
          ? (catalogByContent.get(JSON.stringify([seriesId, donorName, donorDate])) ?? [])
          : [];
      const alreadyLinked = existing.some(
        (link) => link.episode_identity_id === current?.identity_id
      );
      const differingTitle = localName && donorName && localName !== donorName;
      const differingDate = localDate && donorDate && localDate !== donorDate;
      const positionNeedsProof =
        selectedOrders.has(seriesId) ||
        (placeholder && differingDate) ||
        (differingTitle && (differingDate || !localDate || !donorDate || sameContent.length > 0));
      const verifiedAlias = holders[0]?.confidence !== undefined &&
        holders[0].confidence >= 0.9 && holders[0].verified_at !== null;
      // An existing exact path can prove continuity through metadata drift. A different episode
      // independently supported by the source takes precedence over the legacy numbering.
      const existingCoordinate = alreadyLinked &&
        (!verifyRetained || sameContent.length !== 1 || sameContent[0]?.identity_id === current?.identity_id);
      const existingClaim = claimed && existing.some(link => link.episode_identity_id === claimed.identity_id);
      const providerId = native.tvdbId ? providerOwners?.get(native.tvdbId) : undefined;
      const providerTarget = providerId ? catalogById.get(providerId) : undefined;
      if (providerOwners && (!providerTarget || providerTarget.series_identity_id !== seriesId ||
          (claimed && (claimed.identity_id !== providerId || !verifiedAlias)))) break;
      const target = providerTarget ??
        ((!verifyRetained || verifiedAlias || existingClaim ? claimed : undefined) ??
          (existingCoordinate || !positionNeedsProof ? current : undefined) ??
          (sameContent.length === 1 ? sameContent[0] : undefined));
      if (target) {
        if (
          native.tvdbId &&
          aliasesByEpisode.get(target.identity_id)?.some((a) => a.value !== String(native.tvdbId))
        )
          break;
        if (refreshOnly) {
          const nativeIdValid = Number.isSafeInteger(native.tvdbId) && (native.tvdbId ?? 0) > 0;
          const hasTargetAlias = verifiedAlias && holders[0]?.identity_id === target.identity_id;
          const sameUniqueContent =
            sameContent.length === 1 && sameContent[0]?.identity_id === target.identity_id;
          exactRefreshOwners &&= nativeIdValid &&
            (providerTarget ? providerTarget.identity_id === target.identity_id :
              target.identity_id === current?.identity_id && (hasTargetAlias || sameUniqueContent));
        }
        targets.push({
          identityId: target.identity_id,
          native,
          local: { season: target.season_number, episode: target.episode_number },
        });
      } else {
        const title = native.title?.trim();
        const date = native.airDate;
        if (
          !native.tvdbId ||
          !Number.isSafeInteger(native.tvdbId) ||
          native.tvdbId < 1 ||
          !title ||
          !date ||
          !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
          native.monitored === null ||
          current ||
          selectedOrders.has(seriesId) ||
          !existingSeasons.has(coordinate(seriesId, native.season, 0)) ||
          byEpisode.get(seriesId)?.some((e) => sonarrEpisodeTitleKey(e.title) === sonarrEpisodeTitleKey(title))
        )
          break;
        targets.push({ identityId: null, native, local: null });
      }
    }
    if (
      targets.length !== nativeLinks.length ||
      new Set(
        targets.map((t) => t.identityId ?? coordinate(seriesId, t.native.season, t.native.episode))
      ).size !== targets.length
    ) {
      hold("episode-identity-unverified");
      continue;
    }
    const occupied = new Set(targets.map((target) => target.identityId));
    const explicitOwner = asset && explicitSeriesOwners.get(asset.id);
    if (asset && (movieAssets.has(asset.id) ||
      (explicitOwner && explicitOwner !== seriesId) ||
      ownershipByAsset.get(asset.id)?.some((row) => !occupied.has(row.episode_identity_id)))) {
      hold("local-file-owner-conflict");
      continue;
    }
    const missing = targets.filter(
      (target) => !existing.some((link) => link.episode_identity_id === target.identityId)
    );
    if (refreshOnly) {
      // A replacement may update physical evidence only after every native episode already owns
      // this canonical path and its local identity is independently corroborated.
      const before = refreshAssetsByPath.get(filePath);
      if (!before || missing.length || !exactRefreshOwners ||
          await hasOtherFileOwner(db, before.id, seriesId)) {
        hold("metadata-existing-owner-unverified");
        continue;
      }
      const evidence = await probe(filePath);
      const replacement = await reviewSonarrReplacement(db, before, file, evidence, allowedRoots);
      if (replacement.status !== "ready" || !evidence) {
        if (replacement.status !== "unchanged")
          hold(replacement.status === "replacement-unverified" ? "metadata-replacement-unverified" :
            "metadata-file-" + replacement.status);
        continue;
      }
      metadataRefreshes.push({ file, seriesId, targets, before, evidence,
        stalePhysical: replacement.stalePhysical, rootPrefixes: allowedRoots });
      continue;
    }
    if (!missing.length) {
      if (verifyRetained) {
        const evidence = await probe(filePath);
        if (!evidence || !asset || asset.missing_since || asset.post_processing_until ||
          Number(asset.size_bytes) !== evidence.sizeBytes ||
          (asset.device_id && asset.device_id !== evidence.deviceId) ||
          (asset.inode && asset.inode !== evidence.inode) ||
          (asset.mtime && asset.mtime !== evidence.mtime))
          hold("sonarr-retained-file-evidence-changed");
        else retained.add(filePath);
      }
      continue;
    }
    const evidence = await probe(filePath);
    if (!evidence || asset?.missing_since) {
      hold("file-unavailable");
      continue;
    }
    if (file.sizeBytes <= 0 || file.sizeBytes !== evidence.sizeBytes) {
      hold("file-size-changed");
      continue;
    }
    if (
      asset &&
      (asset.size_bytes !== evidence.sizeBytes ||
        (asset.device_id && asset.device_id !== evidence.deviceId) ||
        (asset.inode && asset.inode !== evidence.inode))
    ) {
      hold("registered-file-changed");
      continue;
    }
    files.push({ file, seriesId, assetId: asset?.id ?? null, targets: missing, evidence });
  }
  const localClaims = Map.groupBy(
    files.flatMap((file) =>
      file.targets
        .filter((target) => target.identityId)
        .map((target) => ({ file, id: target.identityId }))
    ),
    (row) => row.id
  );
  const disputed = new Set(
    [...localClaims.values()]
      .filter((rows) => rows.length > 1)
      .flatMap((rows) => rows.map((row) => row.file))
  );
  for (const file of disputed)
    held.push({ path: file.file.donorPath, reason: "competing-local-episode-links" });
  const replacementsByInode = Map.groupBy(metadataRefreshes,
    ({ evidence }) => JSON.stringify([evidence.deviceId, evidence.inode]));
  for (const rows of replacementsByInode.values()) {
    if (rows.length > 1) {
      for (const { file } of rows) held.push({ path: file.donorPath, reason: "metadata-replacement-unverified" });
    }
  }
  return { files: files.filter((file) => !disputed.has(file)), metadataRefreshes, held,
    ...(verifyRetained ? { retained } : {}) };
}

export async function hasOtherFileOwner(db: Db, assetId: string, seriesId: string): Promise<boolean> {
  const row = await db.selectFrom("file_assets").select("id").where("id", "=", assetId)
    .where(({ exists, or, selectFrom }) => or([
      exists(selectFrom("series_file_assignments").select("file_asset_id")
        .where("file_asset_id", "=", assetId).where("series_identity_id", "!=", seriesId)),
      exists(selectFrom("track_file_mappings").select("file_asset_id").where("file_asset_id", "=", assetId)),
      exists(selectFrom("edition_format_assets").select("file_asset_id").where("file_asset_id", "=", assetId)),
      exists(selectFrom("audiobook_parts").select("file_asset_id").where("file_asset_id", "=", assetId)),
      exists(selectFrom("comic_issues").select("file_asset_id").where("file_asset_id", "=", assetId)),
      exists(selectFrom("podcast_episodes").select("file_asset_id").where("file_asset_id", "=", assetId)),
      exists(selectFrom("periodical_issues").select("file_asset_id").where("file_asset_id", "=", assetId)),
      exists(selectFrom("creator_media").select("file_asset_id").where("file_asset_id", "=", assetId)),
      exists(selectFrom("video_file_release_claims").select("file_asset_id").where("file_asset_id", "=", assetId)),
    ])).executeTakeFirst();
  return !!row;
}

export async function applySonarrLinks(db: Db, plan: SonarrLinkPlan, probe: Probe) {
  if (!db.isTransaction) throw new Error("Reviewed Sonarr links require an owning transaction.");
  if (plan.metadataRefreshes.length && (plan.held.length || plan.files.length))
    conflict("Review the complete Sonarr metadata selection before applying.");
  const inventory = new FileAssetRepository(db);
  const identities = new IdentityRepository(db);
  const series = new SeriesRepository(db);
  const counts = { assets: 0, links: 0, episodes: 0 };
  for (const { file, seriesId, assetId, targets, evidence } of plan.files) {
    if (JSON.stringify(await probe(file.donorPath)) !== JSON.stringify(evidence))
      conflict("A reviewed Sonarr file changed during Apply.");
    let id = assetId;
    if (!id) {
      const asset = await inventory.upsertByPath(
        {
          path: file.donorPath,
          ...evidence,
          mediaInfo: file.mediaInfo ?? undefined,
          ...(file.quality !== null ? { importQuality: file.quality } : {}),
        },
        { requireFresh: true }
      );
      id = asset.id;
      counts.assets++;
    }
    const episodeIds = [];
    for (const { identityId, native } of targets) {
      if (identityId) {
        episodeIds.push(identityId);
      } else {
        const created = await series.addEpisode(seriesId, {
          seasonNumber: native.season,
          episodeNumber: native.episode,
          title: native.title!,
          airDate: native.airDate!,
          monitored: native.monitored!,
        });
        const alias = await identities.setExternalAlias(created, {
          provider: "tvdb",
          namespace: "episode",
          value: String(native.tvdbId),
        });
        if (alias.conflictId)
          conflict("The reviewed TVDB episode identity is no longer available.");
        episodeIds.push(created);
        counts.episodes++;
      }
    }
    await series.mapFileToEpisodes(id, episodeIds);
    counts.links += episodeIds.length;
  }
  for (const { before, file, evidence, targets, stalePhysical, rootPrefixes } of plan.metadataRefreshes) {
    if (JSON.stringify(await probe(before.path)) !== JSON.stringify(evidence))
      conflict("A reviewed Sonarr replacement changed during Apply.");
    for (const duplicate of stalePhysical) {
      if (!await isMissingSonarrFile(duplicate.path, rootPrefixes))
        conflict("A historical Sonarr file reappeared during Apply.");
    }
    const now = nowIso();
    const result = await db.updateTable("file_assets").set({
      size_bytes: evidence.sizeBytes,
      inode: evidence.inode!,
      mtime: evidence.mtime,
      link_count: evidence.linkCount!,
      verified_at: now,
      updated_at: now,
      quick_hash: null,
      media_info: null,
      import_quality: file.quality,
    })
      .where("id", "=", before.id)
      .where("path", "=", before.path)
      .where("device_id", "=", before.device_id)
      .where("inode", "=", before.inode)
      .where("size_bytes", "=", before.size_bytes)
      .where("mtime", "=", before.mtime)
      .where("updated_at", "=", before.updated_at)
      .where("quick_hash", before.quick_hash === null ? "is" : "=", before.quick_hash)
      .where("media_info", before.media_info === null ? "is" : "=", before.media_info)
      .where("import_quality", before.import_quality === null ? "is" : "=", before.import_quality)
      .where("import_revision", "is", null)
      .where("missing_since", "is", null)
      .where("post_processing_until", "is", null)
      .where(({ and, exists, not, selectFrom }) => {
        const owners = selectFrom("episode_file_mappings")
          .select("episode_identity_id").where("file_asset_id", "=", before.id);
        const expected = targets.map((target) => target.identityId!);
        return and([
          ...expected.map((id) => exists(owners.where("episode_identity_id", "=", id))),
          not(exists(owners.where("episode_identity_id", "not in", expected))),
        ]);
      })
      .executeTakeFirst();
    if (Number(result.numUpdatedRows) !== 1)
      conflict("A reviewed Sonarr file record changed during Apply.");
  }
  return { ...counts, assetsRefreshed: plan.metadataRefreshes.length };
}
