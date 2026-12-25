import { createHash, randomUUID } from "node:crypto";
import type { AppConfig } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import { withRepresentationWrite } from "@mediarr/domain";
import {
  applyPlan,
  mapArrReleaseRestriction,
  readDonorFiles,
  type MigrationPlan,
} from "@mediarr/migration";
import { SafeHttpClient } from "@mediarr/networking";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { createBackup, verifyBackup } from "../services/backup.js";
import { beginMigrationConfigRestorePoint } from "../services/configRestorePoints.js";
import { currentAdminArrPolicyRepair } from "../services/currentAdminDatabaseWrite.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import type { Runtime } from "../services/runtime.js";
import {
  applySonarrProviderAliases,
  applySonarrProviderRebinds,
  planSonarrProviderLinks,
  recordSonarrLinkDecisions,
  resolveSonarrProviderSelection,
  sonarrTitleVerifiedLookup,
  SONARR_PROVIDER_REVIEW_FILES,
  verifySonarrMetadataOwners,
  type SonarrProviderRefusal,
  type SonarrProviderSelection,
} from "../services/sonarrProviderLinks.js";
import { applySonarrLinks, planSonarrLinks } from "../services/sonarrReviewedLinks.js";
import { keptSourceKey } from "../services/sourceLinks.js";
import { inspectFile } from "./radarrLinksRules.js";

const route = "/migration/sonarr/links-rules";
const mode = "sonarr-links-rules-preview";
const key = z.string().min(1).max(512);
const refreshPaths = z.array(z.string().min(1).max(4096)).min(1).max(25)
  .refine((paths) => new Set(paths).size === paths.length, "Choose each path once.");
const providerSelection = z.array(z.strictObject({
  path: z.string().min(1).max(4096),
  disposition: z.enum(["link", "retain", "rebind", "release", "accept", "detach"]),
})).min(1).max(SONARR_PROVIDER_REVIEW_FILES)
  .refine((rows) => new Set(rows.map((row) => row.path)).size === rows.length, "Choose each path once.");
const previewSchema = z.strictObject({
  url: z.string().url().max(512),
  apiKey: key.optional(),
  refreshMetadataPaths: refreshPaths.optional(),
  verifyMetadataWithProvider: z.literal(true).optional(),
  providerReview: providerSelection.optional(),
}).refine((body) => !(body.refreshMetadataPaths && body.providerReview), "Choose one review mode.")
  .refine((body) => !body.verifyMetadataWithProvider || body.refreshMetadataPaths, "Select metadata paths for provider verification.");
const applySchema = z.strictObject({ reportId: z.string().uuid(), apiKey: key.optional() });

function conflict(message: string): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}

/** A typed key, or else the sealed key of this Sonarr's kept source link. */
async function donorKey(db: Db, runtime: Runtime, url: string, typed: string | undefined): Promise<string> {
  const apiKey = typed ?? await keptSourceKey(db, runtime.secretBox, "sonarr", url);
  if (!apiKey) conflict("Enter the Sonarr API key, or keep this Sonarr as a source first.");
  return apiKey;
}

export function registerSonarrLinksRules(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime,
  config: Pick<AppConfig, "allowPrivateHosts" | "dataDir" | "database">
) {
  const http = new SafeHttpClient({
    allowPrivateHosts: config.allowPrivateHosts,
    timeoutMs: 60_000,
  });
  async function source(url: string, apiKey: string, filesOnly: boolean) {
    const address = new URL(url);
    if (
      !["http:", "https:"].includes(address.protocol) ||
      address.username ||
      address.password ||
      address.search ||
      address.hash
    )
      conflict("Use a Sonarr address without credentials, query or fragment.");
    const base = url.replace(/\/+$/, "");
    const [snapshot, response] = await Promise.all([
      readDonorFiles(http, { app: "sonarr", url: base, apiKey }, { reviewSonarrEpisodes: true }),
      filesOnly ? null : http.request(base + "/api/v3/releaseprofile", {
          headers: { "x-api-key": apiKey, accept: "application/json" },
        }),
    ]);
    const ruleRows = response ? response.json() : [];
    if (
      !Array.isArray(ruleRows) ||
      ruleRows.length > 256 ||
      ruleRows.some(
        (row) =>
          !row || typeof row !== "object" || Array.isArray(row) || typeof row.enabled !== "boolean"
      )
    )
      conflict("Invalid Sonarr release restriction inventory.");
    const rules: MigrationPlan = {
      source: snapshot.source,
      items: [],
      unsupported: [],
      conflicts: [],
    };
    const ids = new Set<string>();
    for (const row of ruleRows
      .filter((row) => row.enabled)
      .sort((a, b) => Number(a.id) - Number(b.id))) {
      const result = mapArrReleaseRestriction(snapshot.source, row);
      if (result.unsupported || !result.rules.length)
        conflict("An active Sonarr release restriction cannot be preserved exactly.");
      for (const payload of result.rules) {
        if (ids.has(payload.sourceId)) conflict("Sonarr supplied a duplicate release rule.");
        ids.add(payload.sourceId);
        rules.items.push({
          kind: "release-restriction",
          name: payload.spec.name,
          action: "create",
          provenance: "Sonarr active release profile " + String(row.id),
          payload,
        });
      }
    }
    return { snapshot, rules };
  }

  // TMDB's TVDB cross-reference, checked against the unique episode title in Mediarr's TMDB catalogue.
  const lookup = sonarrTitleVerifiedLookup(db, (tvdbId: string) =>
    runtime.metadataGovernor.schedule("tmdb", "foreground",
      () => runtime.tmdb.episodeIdentityByTvdb(tvdbId)));
  // A provider review holds the files it cannot verify, so one refusal does not sink a large batch.
  const resolve = async (snapshot: Awaited<ReturnType<typeof source>>["snapshot"], selection: SonarrProviderSelection[]) => {
    const refused: SonarrProviderRefusal[] = [];
    const selected = await resolveSonarrProviderSelection(snapshot, selection, lookup, refused);
    return { selected, refused };
  };

  // A file the provider cannot verify gets no owner, so the plan holds that file and not the whole review.
  const reviewMetadata = (snapshot: Awaited<ReturnType<typeof source>>["snapshot"], paths: string[]) =>
    resolveSonarrProviderSelection(snapshot, paths.map((path) => ({ path, disposition: "retain" })), lookup, []);

  async function prepare(
    connection: Db,
    donor: Awaited<ReturnType<typeof source>>,
    refreshMetadataPaths?: string[],
    providerEvidence?: Awaited<ReturnType<typeof resolve>>,
    metadataEvidence?: Awaited<ReturnType<typeof reviewMetadata>>,
  ) {
    const provider = providerEvidence
      ? await planSonarrProviderLinks(connection, providerEvidence.selected, inspectFile, providerEvidence.refused)
      : null;
    const metadataOwners = metadataEvidence
      ? await verifySonarrMetadataOwners(connection, metadataEvidence)
      : undefined;
    const plan = provider?.plan ??
      await planSonarrLinks(connection, donor.snapshot, inspectFile, refreshMetadataPaths, false, metadataOwners);
    const stableFiles = plan.files.map(({ file, ...selection }) => ({
      ...selection,
      file: {
        ...file,
        mediaInfo: file.mediaInfo ? { ...file.mediaInfo, analyzedAt: undefined } : null,
      },
    }));
    const digest = createHash("sha256")
      .update(
        JSON.stringify({
          source: donor.snapshot.source,
          files: stableFiles,
          held: plan.held,
          rules: donor.rules.items,
          ...(provider ? { providerReviewed: provider.reviewed } : {}),
          ...(metadataEvidence ? { metadataEvidence: metadataEvidence.map(({ file, episodes }) =>
            ({ path: file.donorPath, fileId: file.sonarrFileId, episodes })) } : {}),
          ...(refreshMetadataPaths ? {
            refreshMetadataPaths,
            metadataRefreshes: plan.metadataRefreshes.map(({ file, ...review }) => ({
              ...review,
              donorSize: file.sizeBytes,
              donorQuality: file.quality,
            })),
          } : {}),
        })
      )
      .digest("hex");
    return { plan, digest, provider };
  }

  app.post(
    route + "/preview",
    { schema: { tags: ["migration"], body: previewSchema } },
    async (req) => {
      const scope = await currentAdminReadScope(req, db);
      const { url, apiKey, refreshMetadataPaths, providerReview, verifyMetadataWithProvider } =
        req.body as z.infer<typeof previewSchema>;
      const donor = await source(url, await donorKey(db, runtime, url, apiKey), Boolean(refreshMetadataPaths || providerReview));
      const providerEvidence = providerReview ? await resolve(donor.snapshot, providerReview) : undefined;
      const metadataEvidence = verifyMetadataWithProvider && refreshMetadataPaths
        ? await reviewMetadata(donor.snapshot, refreshMetadataPaths) : undefined;
      const { plan, digest, provider } = await prepare(db, donor, refreshMetadataPaths, providerEvidence, metadataEvidence);
      if ((await currentAdminReadScope(req, db)).key !== scope.key)
        conflict("Administrator changed during preview.");
      const id = randomUUID();
      const summary = {
        links: plan.files.reduce((total, row) => total + row.targets.length, 0),
        episodes: plan.files.reduce(
          (total, row) => total + row.targets.filter((t) => !t.identityId).length,
          0
        ),
        files: plan.files.map(({ file, seriesId, assetId, targets }) => ({
          path: file.donorPath,
          title: file.itemTitle,
          tvdbId: file.externalId,
          seriesId,
          existingAssetId: assetId,
          targets,
        })),
        held: plan.held,
        rules: donor.rules.items.map((item) => item.payload),
        ...(provider ? { providerReviewed: provider.reviewed.map(({ path, disposition, episodeIds, previousEpisodeId, previousEpisodeIds }) =>
          ({ path, disposition, episodeIds,
            ...(previousEpisodeId ? { previousEpisodeId, previousEpisodeIds } : {}) })) } : {}),
        ...(refreshMetadataPaths ? {
          metadataRefreshes: plan.metadataRefreshes.map(({ file, seriesId, before, evidence, targets }) => ({
            path: file.donorPath,
            title: file.itemTitle,
            tvdbId: file.externalId,
            seriesId,
            existingAssetId: before.id,
            targets,
            before: { sizeBytes: Number(before.size_bytes), inode: before.inode, mtime: before.mtime },
            after: { sizeBytes: evidence.sizeBytes, inode: evidence.inode, mtime: evidence.mtime },
          })),
        } : {}),
      };
      await db
        .insertInto("migration_reports")
        .values({
          id,
          source_app: "sonarr",
          source_location: donor.snapshot.source.location,
          source_version: donor.snapshot.source.version,
          mode,
          plan: JSON.stringify({ scope: scope.key, summary, refreshMetadataPaths, providerReview, verifyMetadataWithProvider }),
          plan_hash: digest,
          result: null,
          created_at: nowIso(),
        })
        .execute();
      return { reportId: id, ...summary };
    }
  );

  app.post(
    route + "/apply",
    { schema: { tags: ["migration"], body: applySchema } },
    async (req) => {
      const authorize = currentAdminArrPolicyRepair(req, runtime);
      const scope = await currentAdminReadScope(req, db);
      const { reportId, apiKey } = req.body as z.infer<typeof applySchema>;
      const read = (candidate: Db) =>
        candidate
          .selectFrom("migration_reports")
          .selectAll()
          .where("id", "=", reportId)
          .where("mode", "=", mode)
          .executeTakeFirst();
      const review = await read(db);
      const reviewedPlan = review ? JSON.parse(review.plan) : null;
      if (!review || reviewedPlan?.scope !== scope.key)
        conflict("Select a preview from the current administrator.");
      if (review.result) return JSON.parse(review.result) as unknown;
      const refreshMetadataPaths = reviewedPlan.refreshMetadataPaths as string[] | undefined;
      if (refreshMetadataPaths &&
          (reviewedPlan.summary.held.length || !reviewedPlan.summary.metadataRefreshes.length))
        conflict("Preview only paths with verified Sonarr metadata refreshes.");
      const providerReview = reviewedPlan.providerReview === undefined
        ? undefined
        : providerSelection.parse(reviewedPlan.providerReview);
      if (providerReview && reviewedPlan.summary.held.length)
        conflict("Remove the held files from the selection and preview again.");
      const donor = await source(review.source_location, await donorKey(db, runtime, review.source_location, apiKey), Boolean(refreshMetadataPaths || providerReview));
      const providerEvidence = providerReview ? await resolve(donor.snapshot, providerReview) : undefined;
      const metadataEvidence = reviewedPlan.verifyMetadataWithProvider === true && refreshMetadataPaths
        ? await reviewMetadata(donor.snapshot, refreshMetadataPaths) : undefined;
      await db.transaction().execute(authorize);
      const grant = await runtime.effectBroker.authorize(
        "FILESYSTEM_WRITE",
        "migration.arr.backup"
      );
      if (!grant.granted) throw new AppError(ErrorCode.EFFECT_DENIED, grant.reason, 503);
      const backup = await createBackup(db, config);
      if (!(await verifyBackup(config, backup.name)).ok)
        conflict("The pre-change recovery snapshot could not be verified.");
      return db.transaction().execute(async (trx) => {
        await authorize(trx);
        return withRepresentationWrite(trx, async (locked) => {
          const current = await read(locked);
          if (!current || JSON.parse(current.plan).scope !== scope.key)
            conflict("Preview changed.");
          if (current.result) return JSON.parse(current.result) as unknown;
          const { plan, digest, provider } = await prepare(locked, donor, refreshMetadataPaths, providerEvidence, metadataEvidence);
          if (digest !== current.plan_hash)
            conflict("Sonarr or Mediarr changed since preview. Preview again.");
          const applied = await applySonarrLinks(locked, plan, inspectFile);
          const linksRebound = provider ? await applySonarrProviderRebinds(locked, provider.reviewed) : 0;
          const aliasesVerified = provider ? await applySonarrProviderAliases(locked, provider.reviewed) : 0;
          const decisionsRecorded = provider
            ? await recordSonarrLinkDecisions(locked, provider.reviewed, requireAdmin(req).id) : 0;
          const rules = refreshMetadataPaths || provider
            ? { failed: [], merged: 0, created: 0, skipped: 0 }
            : await applyPlan(locked, donor.rules, runtime.secretBox, {
                beforeConfigurationMutation: (connection, items) =>
                  beginMigrationConfigRestorePoint(connection, items, runtime.secretBox),
              });
          if (
            rules.failed.length ||
            rules.merged ||
            rules.created + rules.skipped !== donor.rules.items.length
          )
            conflict("The selected Sonarr release rules could not be applied exactly.");
          for (const { file, evidence } of [...plan.files, ...plan.metadataRefreshes]) {
            if (JSON.stringify(await inspectFile(file.donorPath)) !== JSON.stringify(evidence))
              conflict("A reviewed Sonarr file changed before commit.");
          }
          const retained = provider?.reviewed.filter((row) => row.disposition === "retain") ?? [];
          for (const { path, evidence } of provider?.reviewed ?? []) {
            if (JSON.stringify(await inspectFile(path)) !== JSON.stringify(evidence))
              conflict("A provider-verified Sonarr file changed before commit.");
          }
          const result = {
            reportId,
            backup: backup.name,
            linksCreated: applied.links,
            assetsCreated: applied.assets,
            episodesCreated: applied.episodes,
            rulesCreated: rules.created,
            rulesAlreadyPresent: rules.skipped,
            ...(refreshMetadataPaths ? { assetsRefreshed: applied.assetsRefreshed } : {}),
            ...(provider ? { retainedConfirmed: retained.length, aliasesVerified, linksRebound, decisionsRecorded } : {}),
          };
          await locked
            .updateTable("migration_reports")
            .set({ result: JSON.stringify(result) })
            .where("id", "=", reportId)
            .execute();
          return result;
        });
      });
    }
  );
}
