import path from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { isPostgresDb, nowIso, type Db } from "@mediarr/database";
import { mapPath, normalizeMappings, unlinkStaleMissingFiles, type DonorFileSnapshot, type ReconcileFinding, type ReconcileOptions, type ReconcileReport } from "@mediarr/migration";
import { refreshSonarrFileEvidence } from "./sonarrFileRefresh.js";
import { planSonarrLinks } from "./sonarrReviewedLinks.js";
import { retainedSonarrHistoricalAlternates, type SonarrImportWitness } from "./sonarrHistoricalAlternates.js";

const canonical = (file: string) => path.isAbsolute(file) && path.posix.normalize(file) === file;
const contains = (root: string, file: string) => root !== "/" && file.startsWith(`${root.replace(/\/$/, "")}/`);
const slash = (file: string) => file.replace(/\\/g, "/");

export async function inspectSonarrEvidenceFile(file: string) {
  try {
    if (slash(await realpath(file)) !== file) return null;
    const item = await lstat(file, { bigint: true });
    if (!item.isFile()) return null;
    return {
      sizeBytes: Number(item.size),
      mtime: new Date(Number(item.mtimeMs)).toISOString(),
      deviceId: String(item.dev),
      inode: String(item.ino),
      linkCount: Number(item.nlink),
    };
  } catch {
    return null;
  }
}

/**
 * Standard Sonarr reconciliation records evidence only; linking stays in the reviewed workflow.
 * Apply writes two things: registered files are brought up to date when Sonarr replaced them
 * (`refreshSonarrFileEvidence`), and an episode whose linked donor file was verified on disk
 * forgets its links to files missing for longer than a day (`unlinkStaleMissingFiles`).
 */
export async function verifySonarrFileEvidence(db: Db, snapshot: DonorFileSnapshot, options: ReconcileOptions & {
  onHeldFinding?: (finding: ReconcileFinding) => void;
  historicalImports?: ReadonlyMap<string, SonarrImportWitness>;
}): Promise<ReconcileReport> {
  if (snapshot.source.app !== "sonarr" || !snapshot.rootFolders.length)
    throw new Error("Sonarr file evidence requires the native Sonarr root inventory.");
  const startedAt = nowIso();
  const mappings = normalizeMappings(options.pathMappings ?? []);
  const mappedRoots = [...new Set(snapshot.rootFolders.map(root => mapPath(root, mappings)))];
  const roots = await db.selectFrom("root_folders").select("path").where("domain", "in", ["series", "anime"]).execute();
  const allowedRoots = roots.map(root => slash(root.path));
  const onlineRoots: string[] = [];
  for (const root of mappedRoots) {
    if (canonical(root) && allowedRoots.some(allowed => allowed === root || contains(allowed, root)) &&
        await options.rootExists?.(root))
      onlineRoots.push(root);
  }
  const report: ReconcileReport = {
    source: snapshot.source, mode: options.mode, startedAt, finishedAt: startedAt, domain: "series",
    pathMappings: mappings, unmountedRoots: mappedRoots.filter(root => !onlineRoots.includes(root)),
    counts: {
      donorItems: snapshot.items.length, donorItemsWithFiles: snapshot.items.filter(row => row.hasFile).length,
      donorFiles: snapshot.files.length, matchedIdentity: 0, verified: 0, sizeMismatch: 0,
      unverifiable: 0, missingOnDisk: 0, unmatchedItem: 0, unmatchedEpisode: 0, unmatchedTrack: 0,
      mediarrOnlyFiles: 0, markedMissing: 0,
    },
    changes: { assetsCreated: 0, assetsUpdated: 0, linksCreated: 0, representationsFilled: 0, markedMissing: 0 },
    findings: { unmatched: [], missingOnDisk: [], sizeMismatch: [], unverifiable: [], sonarrHeld: [] },
    sonarrIdentity: { version: 1, retained: 0, linked: 0, held: 0 },
  };
  const sample = (list: ReconcileFinding[], finding: ReconcileFinding) => {
    if (list.length < (options.sampleLimit ?? 200)) list.push(finding);
  };
  const entries = snapshot.files.map(file => ({ file, local: mapPath(file.donorPath, mappings) }));
  const mappedFiles = entries.map(({ file, local }) => ({ ...file, donorPath: local }));
  const physical = new Map<string, Awaited<ReturnType<ReconcileOptions["stat"]>>>();
  const mountedFile = (file: string) => canonical(file) && onlineRoots.some(root => contains(root, file));
  const probe = async (file: string) => physical.get(file) ?? null;
  const batchSize = 24;
  for (let offset = 0; offset < entries.length; offset += batchSize) {
    options.signal?.throwIfAborted();
    await Promise.all(entries.slice(offset, offset + batchSize).map(async ({ local }) => {
      if (mountedFile(local)) physical.set(local, await options.stat(local));
    }));
    options.onProgress?.(Math.min(offset + batchSize, entries.length), entries.length, "verifying Sonarr files");
  }
  options.signal?.throwIfAborted();
  if (options.mode === "apply")
    // Before planning, so the links are judged against what is on disk now.
    report.changes.assetsUpdated = await refreshSonarrFileEvidence(db, entries.flatMap(({ file, local }) => {
      const evidence = physical.get(local);
      return evidence && file.sizeBytes > 0 && file.sizeBytes === evidence.sizeBytes ? [{ path: local, file, evidence }] : [];
    }), options.signal);
  const donorOwners = new Set(snapshot.items.map(item => item.externalId));
  const transaction = db.transaction();
  const { plan, extraFiles, historical } = await (isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction)
    .execute(async (trx) => {
      const plan = await planSonarrLinks(trx, { ...snapshot, files: mappedFiles }, probe, [], true);
      const historical = options.historicalImports?.size
        ? await retainedSonarrHistoricalAlternates(trx, entries, plan.retained ?? new Set(),
          new Set(plan.held.filter(row => row.reason === "donor-episode-unassigned").map(row => row.path)), physical, options.historicalImports)
        : new Map<string, string>();
      const links = await trx.selectFrom("episode_file_mappings as mapping")
        .innerJoin("file_assets as asset", "asset.id", "mapping.file_asset_id")
        .innerJoin("episodes as episode", "episode.identity_id", "mapping.episode_identity_id")
        .innerJoin("external_aliases as alias", "alias.identity_id", "episode.series_identity_id")
        .select(["asset.path", "alias.value as externalId"]).distinct()
        .where("asset.missing_since", "is", null).where("alias.provider", "=", "tvdb")
        .where("alias.namespace", "=", "series").execute();
      return { plan, historical, extraFiles: links.filter(row => donorOwners.has(row.externalId)).map(row => slash(row.path)) };
    });
  for (const [old, active] of historical) {
    options.signal?.throwIfAborted();
    const [oldStat, activeStat] = await Promise.all([options.stat(old), options.stat(active)]);
    if (JSON.stringify(oldStat) !== JSON.stringify(physical.get(old)) ||
        JSON.stringify(activeStat) !== JSON.stringify(physical.get(active))) historical.delete(old);
  }
  const identity = report.sonarrIdentity!;
  const reasonCounts: Record<string, number> = {};
  let historicalCount = 0;
  const otherHolds: ReconcileFinding[] = [];
  const verifiedLinked: string[] = [];
  const holds = new Map(plan.held.map(row => [row.path, row.reason]));
  for (const candidate of plan.files) holds.set(candidate.file.donorPath, "sonarr-link-requires-review");
  for (const { file, local } of entries) {
    const disk = physical.get(local);
    const heldReason = holds.get(local);
    const historicalAlternate = heldReason === "donor-episode-unassigned" && historical.has(local);
    const finding = (reason: string) => ({
      title: file.itemTitle, externalId: file.externalId, donorPath: file.donorPath, mediarrPath: local, reason,
    });
    let reason = historicalAlternate ? undefined : heldReason;
    if (heldReason !== "ambiguous-series-or-path") report.counts.matchedIdentity++;
    if (!physical.has(local)) {
      report.counts.unverifiable++;
      reason = "sonarr-path-unverifiable";
      sample(report.findings.unverifiable, finding(reason));
    } else if (!disk) {
      report.counts.missingOnDisk++;
      reason = "sonarr-file-unavailable";
      sample(report.findings.missingOnDisk, finding(reason));
    } else {
      report.counts.verified++;
      if (file.sizeBytes <= 0 || file.sizeBytes !== disk.sizeBytes) {
        report.counts.sizeMismatch++;
        reason = "sonarr-size-unverified";
        sample(report.findings.sizeMismatch, finding(reason));
      }
    }
    if (reason || (!historicalAlternate && !plan.retained?.has(local))) {
      identity.held++;
      reason ??= "sonarr-existing-link-unverified";
      reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1;
      options.onHeldFinding?.(finding(reason));
      sample(reason === "episode-identity-unverified" ? report.findings.sonarrHeld! : otherHolds, finding(reason));
    } else {
      identity.retained++;
      verifiedLinked.push(local);
      if (historicalAlternate) historicalCount++;
    }
  }
  const extraPaths = [...new Set(extraFiles)].filter(file => !physical.has(file) && mountedFile(file));
  for (let offset = 0; offset < extraPaths.length; offset += batchSize) {
    options.signal?.throwIfAborted();
    const checked = await Promise.all(extraPaths.slice(offset, offset + batchSize).map(file => options.stat(file)));
    report.counts.mediarrOnlyFiles += checked.filter(Boolean).length;
  }
  options.signal?.throwIfAborted();
  if (options.mode === "apply" && verifiedLinked.length) {
    const removed = await unlinkStaleMissingFiles(db, "episode", verifiedLinked);
    if (removed) report.changes.staleLinksRemoved = removed;
  }
  for (const finding of otherHolds) sample(report.findings.sonarrHeld!, finding);
  report.sonarrHeldReasons = reasonCounts;
  report.sonarrHistoricalAlternates = historicalCount;
  report.finishedAt = nowIso();
  return report;
}
