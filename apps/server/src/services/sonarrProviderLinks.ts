import path from "node:path";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import { IdentityRepository } from "@mediarr/domain";
import type { TmdbEpisodeIdentity } from "@mediarr/metadata";
import type { DonorFileSnapshot, StatResult } from "@mediarr/migration";
import {
  hasOtherFileOwner,
  isMissingSonarrFile,
  sonarrEpisodeTitleKey,
  type SonarrLinkPlan,
} from "./sonarrReviewedLinks.js";

export type SonarrProviderSelection = { path: string; disposition: "link" | "retain" | "rebind" };
type Probe = (path: string) => Promise<StatResult | null>;
type Lookup = (tvdbId: string) => Promise<TmdbEpisodeIdentity>;
type Alias = { identityId: string; value: string; alreadyVerified: boolean };

function conflict(message: string): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}

/** A file a provider review could not verify: held with the refusal instead of failing the batch. */
export type SonarrProviderRefusal = { path: string; reason: "provider-review-refused"; detail: string };
/** Files and native episodes one provider review may cover (owner-approved 2026-12-10). */
export const SONARR_PROVIDER_REVIEW_FILES = 500;
export const SONARR_PROVIDER_REVIEW_EPISODES = 1000;

function refusalOf(error: unknown, path: string): SonarrProviderRefusal {
  if (error instanceof AppError && error.statusCode === 409)
    return { path, reason: "provider-review-refused", detail: error.message };
  throw error;
}

export async function resolveSonarrProviderSelection(
  snapshot: DonorFileSnapshot,
  selection: readonly SonarrProviderSelection[],
  lookup: Lookup,
  /** When given, a file that cannot be verified is collected here instead of failing the review. */
  refused?: SonarrProviderRefusal[]
) {
  const wanted = new Set(selection.map((row) => row.path));
  const filesByPath = Map.groupBy(snapshot.files.filter((file) => wanted.has(file.donorPath)),
    (file) => file.donorPath);
  const episodeClaims = Map.groupBy(snapshot.files.flatMap((file) => file.sonarrEpisodeLinks ?? []),
    (episode) => episode.tvdbId);
  const files = [];
  let episodeCount = 0;
  for (const item of [...selection].sort((a, b) => a.path.localeCompare(b.path))) {
    const [file, duplicate] = filesByPath.get(item.path) ?? [];
    const episodes = file?.sonarrEpisodeLinks;
    if (!file || duplicate || file.domain !== "episode" || !file.sonarrFileId || !episodes?.length ||
        episodes.some((episode) => !Number.isSafeInteger(episode.tvdbId) ||
          Number(episode.tvdbId) < 1 || episodeClaims.get(episode.tvdbId)?.length !== 1)) {
      const message = "A selected file has no unique native Sonarr episode evidence.";
      if (!refused) conflict(message);
      refused.push({ path: item.path, reason: "provider-review-refused", detail: message });
      continue;
    }
    episodeCount += episodes.length;
    if (episodeCount > SONARR_PROVIDER_REVIEW_EPISODES)
      conflict(`Select at most ${SONARR_PROVIDER_REVIEW_EPISODES} Sonarr episodes per provider review.`);
    files.push({ item, file, episodes });
  }
  const resolved = await Promise.all(files.map(async ({ item, file, episodes }) => {
    try {
      return {
        item,
        file,
        episodes: await Promise.all(episodes.map(async (native) => {
          try {
            return { native, provider: await lookup(String(native.tvdbId)) };
          } catch {
            return conflict("TMDB could not uniquely verify a selected Sonarr episode.");
          }
        })),
      };
    } catch (error) {
      if (!refused) throw error;
      refused.push(refusalOf(error, item.path));
      return null;
    }
  }));
  if (refused) refused.sort((a, b) => a.path.localeCompare(b.path));
  return resolved.filter((row): row is NonNullable<typeof row> => row !== null);
}

type ResolvedSelection = Awaited<ReturnType<typeof resolveSonarrProviderSelection>>;
type Review = {
  path: string;
  disposition: SonarrProviderSelection["disposition"];
  episodeIds: string[];
  fileId: number;
  assetId: string | null;
  previousEpisodeId?: string;
  alternatives: { id: string; path: string; missing_since: string | null }[];
  providerIdentities: TmdbEpisodeIdentity[];
  evidence: StatResult;
  aliases: Alias[];
};

async function verifiedOwner(db: Db, provider: string, namespace: string, value: string) {
  const [row, duplicate] = await db.selectFrom("external_aliases")
    .select(["identity_id", "confidence", "verified_at"])
    .where("provider", "=", provider).where("namespace", "=", namespace)
    .where("value", "=", value).limit(2).execute();
  if (!row || duplicate || row.confidence < 0.9 || !row.verified_at)
    conflict("A provider identity is missing, unverified or claimed more than once.");
  return row.identity_id;
}

async function verifyProviderEpisode(db: Db, seriesId: string, provider: TmdbEpisodeIdentity) {
  if (await verifiedOwner(db, "tmdb", "series", provider.tmdbSeriesId) !== seriesId)
    conflict("The verified Sonarr episode belongs to a different series.");
  const identityId = await verifiedOwner(db, "tmdb", "episode", provider.tmdbEpisodeId);
  const local = await db.selectFrom("episodes").select("identity_id")
    .where("series_identity_id", "=", seriesId).where("season_number", "=", provider.season)
    .where("episode_number", "=", provider.episode).limit(2).execute();
  if (local.length !== 1 || local[0]?.identity_id !== identityId)
    conflict("A verified Sonarr target has ambiguous local ownership or episode coordinates.");
  return identityId;
}

export async function verifySonarrMetadataOwners(db: Db, selected: ResolvedSelection) {
  const owners = new Map<number, string>();
  const claimed = new Set<string>();
  for (const { file, episodes } of selected) {
    const seriesId = await verifiedOwner(db, "tvdb", "series", file.externalId);
    for (const { native, provider } of episodes) {
      const identityId = await verifyProviderEpisode(db, seriesId, provider);
      if (claimed.has(identityId)) conflict("More than one selected file claims the same episode.");
      claimed.add(identityId);
      owners.set(native.tvdbId!, identityId);
    }
  }
  return owners;
}

function allowedPath(filePath: string, rootPrefixes: string[]) {
  return path.posix.isAbsolute(filePath) && path.posix.normalize(filePath) === filePath &&
    rootPrefixes.some((root) => filePath.startsWith(root));
}

async function episodeAssets(db: Db, episodeIds: string[]) {
  const direct = db.selectFrom("episode_file_mappings")
    .select("file_asset_id").where("episode_identity_id", "in", episodeIds);
  const represented = db.selectFrom("episode_representation_files as f")
    .innerJoin("episode_representations as r", "r.id", "f.representation_id")
    .select("f.file_asset_id").where("r.episode_identity_id", "in", episodeIds);
  return db.selectFrom("file_assets").select(["id", "path", "missing_since"])
    .where("id", "in", direct.union(represented)).orderBy("id").execute();
}

async function previousEpisodeForCorrection(
  db: Db, seriesId: string, directIds: string[], targets: SonarrLinkPlan["files"][number]["targets"]
) {
  const [target] = targets;
  const [previousId] = directIds;
  const date = target?.native.airDate;
  const title = sonarrEpisodeTitleKey(target?.native.title ?? null);
  if (targets.length !== 1 || !target?.identityId || directIds.length !== 1 ||
      !previousId || previousId === target.identityId || !date || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !title || /^(?:(?:episode|aflevering)\d+|tba|tbd|unknown)$/.test(title))
    conflict("Correct only a single existing link with independently matching episode content.");
  const matching = await db.selectFrom("episodes").select(["identity_id", "title"])
    .where("series_identity_id", "=", seriesId).where("air_date", "=", date).execute();
  const content = matching.filter((row) => sonarrEpisodeTitleKey(row.title) === title);
  const previous = await db.selectFrom("episodes").select(["title", "season_number", "episode_number"])
    .where("series_identity_id", "=", seriesId).where("identity_id", "=", previousId).executeTakeFirst();
  const previousTitle = sonarrEpisodeTitleKey(previous?.title ?? null);
  if (content.length !== 1 || content[0]?.identity_id !== target.identityId ||
      !previous || !previousTitle || previousTitle === title ||
      previous.season_number !== target.native.season || previous.episode_number !== target.native.episode)
    conflict("The current and corrected Sonarr episode links are not independently distinguishable.");
  return previousId;
}

export async function planSonarrProviderLinks(
  db: Db, selected: ResolvedSelection, probe: Probe, refused: readonly SonarrProviderRefusal[] = []
) {
  const roots = await db.selectFrom("root_folders").select("path")
    .where("domain", "in", ["series", "anime"]).execute();
  const rootPrefixes = roots.map((row) => row.path.replace(/\/$/, "") + "/")
    .filter((root) => root !== "/");
  const plan: SonarrLinkPlan = { files: [], metadataRefreshes: [], held: [] };
  const holds: SonarrProviderRefusal[] = [...refused];
  const reviewed: Review[] = [];
  const claimedTargets = new Set<string>();
  const claimedPhysicalFiles = new Set<string>();
  for (const { item, file, episodes } of selected) {
    // Claims count only once the whole file is verified; a refused file is held, not half-claimed.
    const fileTargets = new Set<string>();
    try {
    if (!allowedPath(item.path, rootPrefixes))
      conflict("A selected Sonarr path is outside the canonical series roots.");
    const evidence = await probe(item.path);
    if (!evidence || !evidence.deviceId || !evidence.inode || !evidence.mtime ||
        !Number.isSafeInteger(evidence.linkCount) || (evidence.linkCount ?? 0) < 1 ||
        file.sizeBytes <= 0 || evidence.sizeBytes !== file.sizeBytes)
      conflict("A selected Sonarr file is unavailable or its size has changed.");
    const physicalKey = JSON.stringify([evidence.deviceId, evidence.inode]);
    if (claimedPhysicalFiles.has(physicalKey))
      conflict("Selected Sonarr paths refer to the same physical file.");
    const seriesId = await verifiedOwner(db, "tvdb", "series", file.externalId);
    const targets: SonarrLinkPlan["files"][number]["targets"] = [];
    const aliases: Alias[] = [];
    for (const { native, provider } of episodes) {
      const identityId = await verifyProviderEpisode(db, seriesId, provider);
      if (claimedTargets.has(identityId) || fileTargets.has(identityId))
        conflict("A verified Sonarr target has ambiguous local ownership or episode coordinates.");
      fileTargets.add(identityId);
      const value = String(native.tvdbId);
      const existingAliases = await db.selectFrom("external_aliases")
        .select(["identity_id", "value", "confidence", "verified_at"])
        .where("provider", "=", "tvdb").where("namespace", "=", "episode")
        .where((eb) => eb.or([eb("value", "=", value), eb("identity_id", "=", identityId)])).execute();
      if (existingAliases.length > 1 || existingAliases.some((row) => row.identity_id !== identityId ||
          row.value !== value || row.confidence < 0.9 || !row.verified_at))
        conflict("An existing TVDB episode claim differs from the new provider proof.");
      aliases.push({ identityId, value, alreadyVerified: existingAliases.length === 1 });
      targets.push({ identityId, native, local: { season: provider.season, episode: provider.episode } });
    }
    const episodeIds = aliases.map((alias) => alias.identityId);
    let linkPlan: SonarrLinkPlan["files"][number] | null = null;
    const asset = await db.selectFrom("file_assets").selectAll().where("path", "=", item.path)
      .executeTakeFirst();
    const duplicatePhysical = await db.selectFrom("file_assets").select("id")
      .where("device_id", "=", evidence.deviceId).where("inode", "=", evidence.inode)
      .where("path", "!=", item.path).executeTakeFirst();
    if (duplicatePhysical) conflict("Another Mediarr asset claims the selected physical file.");
    let alternatives: Review["alternatives"] = [];
    let previousEpisodeId: string | undefined;
    if (item.disposition === "link") {
      if (asset) conflict("The selected file already has a Mediarr asset. Review it as an existing link.");
      alternatives = await episodeAssets(db, episodeIds);
      for (const alternative of alternatives) {
        if (!alternative.missing_since || !await isMissingSonarrFile(alternative.path, rootPrefixes))
          conflict("A selected episode already has an active or unverified file.");
      }
      linkPlan = { file, seriesId, assetId: null, targets, evidence };
    } else {
      if (!asset || asset.missing_since || asset.post_processing_until ||
          Number(asset.size_bytes) !== evidence.sizeBytes ||
          (asset.device_id && asset.device_id !== evidence.deviceId) ||
          (asset.inode && asset.inode !== evidence.inode) ||
          (asset.mtime && asset.mtime !== evidence.mtime) ||
          await hasOtherFileOwner(db, asset.id, seriesId))
        conflict("An existing Sonarr asset no longer matches its physical evidence or series.");
      const direct = await db.selectFrom("episode_file_mappings").select("episode_identity_id")
        .where("file_asset_id", "=", asset.id).execute();
      const representations = await db.selectFrom("episode_representation_files as f")
        .innerJoin("episode_representations as r", "r.id", "f.representation_id")
        .select("r.episode_identity_id").where("f.file_asset_id", "=", asset.id).execute();
      const movieOwners = await db.selectFrom("movie_edition_files").select("file_asset_id")
        .where("file_asset_id", "=", asset.id)
        .union(db.selectFrom("movie_representation_files").select("file_asset_id")
          .where("file_asset_id", "=", asset.id)).executeTakeFirst();
      if (movieOwners) conflict("A movie also claims the selected Sonarr asset.");
      if (item.disposition === "rebind") {
        if (representations.length || !asset.device_id || !asset.inode || !asset.mtime ||
            asset.import_revision !== null)
          conflict("A Sonarr correction requires stable evidence and a direct, unrepresented legacy link.");
        previousEpisodeId = await previousEpisodeForCorrection(
          db, seriesId, direct.map((row) => row.episode_identity_id), targets
        );
        alternatives = await episodeAssets(db, episodeIds);
      } else if (direct.length !== episodeIds.length ||
          [...direct, ...representations].some((row) => !episodeIds.includes(row.episode_identity_id)))
        conflict("Existing episode links differ from the verified Sonarr file.");
    }
    reviewed.push({
      ...item, episodeIds, evidence, aliases, alternatives, fileId: file.sonarrFileId!,
      providerIdentities: episodes.map((episode) => episode.provider),
      assetId: asset?.id ?? null,
      ...(previousEpisodeId ? { previousEpisodeId } : {}),
    });
    if (linkPlan) plan.files.push(linkPlan);
    for (const target of fileTargets) claimedTargets.add(target);
    claimedPhysicalFiles.add(physicalKey);
    } catch (error) {
      holds.push(refusalOf(error, item.path));
    }
  }
  // A correction holds while every episode it vacates is taken over by another kept file and its
  // target is free. Holding one correction can break another, so repeat until nothing changes.
  for (let changed = true; changed;) {
    changed = false;
    const claimed = new Set(reviewed.flatMap((row) => row.episodeIds));
    const corrections = reviewed.filter((row) => row.previousEpisodeId !== undefined);
    const vacatedOwners = new Map(corrections.map((row) => [row.assetId, row.previousEpisodeId]));
    for (const row of corrections) {
      try {
        if (!claimed.has(row.previousEpisodeId!))
          conflict("Include a verified file for every episode that would lose its current link.");
        for (const alternative of row.alternatives) {
          if (vacatedOwners.get(alternative.id) === row.episodeIds[0]) continue;
          if (!alternative.missing_since || !await isMissingSonarrFile(alternative.path, rootPrefixes))
            conflict("A corrected episode has an active or unverified file outside the correction.");
        }
      } catch (error) {
        holds.push(refusalOf(error, row.path));
        reviewed.splice(reviewed.indexOf(row), 1);
        changed = true;
        break;
      }
    }
  }
  plan.held = holds.sort((a, b) => a.path.localeCompare(b.path));
  return { plan, reviewed };
}

export async function applySonarrProviderRebinds(db: Db, reviewed: Review[]) {
  if (!db.isTransaction) throw new Error("Reviewed Sonarr corrections require an owning transaction.");
  let corrected = 0;
  for (const row of reviewed) {
    if (!row.previousEpisodeId) continue;
    const [targetId] = row.episodeIds;
    if (!row.assetId || !targetId) conflict("A reviewed Sonarr correction has incomplete ownership.");
    const changed = await db.updateTable("episode_file_mappings")
      .set({ episode_identity_id: targetId })
      .where("file_asset_id", "=", row.assetId).where("episode_identity_id", "=", row.previousEpisodeId)
      .executeTakeFirst();
    if (Number(changed.numUpdatedRows) !== 1)
      conflict("A reviewed Sonarr correction changed during Apply.");
    corrected++;
  }
  return corrected;
}

export async function applySonarrProviderAliases(db: Db, reviewed: Review[]) {
  if (!db.isTransaction) throw new Error("Reviewed Sonarr aliases require an owning transaction.");
  const identities = new IdentityRepository(db);
  let written = 0;
  for (const row of reviewed) {
    for (const alias of row.aliases.filter((candidate) => !candidate.alreadyVerified)) {
      const result = await identities.setExternalAlias(alias.identityId, {
        provider: "tvdb", namespace: "episode", value: alias.value,
      });
      if (result.conflictId) conflict("A reviewed TVDB identity was claimed during Apply.");
      written++;
    }
  }
  return written;
}
