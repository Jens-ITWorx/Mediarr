import { createHash, randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import type { AppConfig } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import { withRepresentationWrite } from "@mediarr/domain";
import {
  applyPlan,
  mapArrReleaseRestriction,
  readDonorFiles,
  reconcileDonorFiles,
  type MigrationPlan,
  type StatResult,
} from "@mediarr/migration";
import { SafeHttpClient } from "@mediarr/networking";
import { ReleaseRestrictionRepository, withReleaseRestrictionWrite } from "@mediarr/release-engine";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { createBackup } from "../services/backup.js";
import { beginConfigRestorePoint, beginMigrationConfigRestorePoint } from "../services/configRestorePoints.js";
import { EventLog } from "@mediarr/jobs";
import { currentAdminArrPolicyRepair } from "../services/currentAdminDatabaseWrite.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import type { Runtime } from "../services/runtime.js";

const route = "/migration/radarr/links-rules";
const mode = "radarr-links-rules-preview";
const phraseRemovalMode = "radarr-ignored-phrase-removal-preview";
const credential = z.string().min(1).max(512);
const previewSchema = z.strictObject({
  url: z.string().url().max(512),
  apiKey: credential,
  removeIgnoredPhrase: z.string().trim().min(1).max(200).optional(),
});
const applySchema = z.strictObject({ reportId: z.string().uuid(), apiKey: credential });

function conflict(message: string): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}

export async function inspectFile(file: string): Promise<StatResult | null> {
  try {
    if ((await realpath(file)) !== file) return null;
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

type SourceSnapshot = Awaited<ReturnType<typeof readDonorFiles>>;
type Donor = { snapshot: SourceSnapshot; restrictions: Record<string, unknown>[] };

async function reviewPhraseRemoval(
  db: Db,
  location: string,
  restrictions: Donor["restrictions"],
  value: string
) {
  if (new Set(restrictions.map(row => row.id)).size !== restrictions.length ||
      restrictions.some(row => !Number.isSafeInteger(row.id) || Number(row.id) < 1))
    conflict("Radarr returned invalid or duplicate release profile IDs.");
  const incoming = restrictions.flatMap(row =>
    mapArrReleaseRestriction({ app: "radarr", location, version: null }, row).rules
  );
  const repo = new ReleaseRestrictionRepository(db);
  const rows = await db.selectFrom("release_restrictions").select(["id", "provenance"])
    .limit(257).execute();
  if (rows.length > 256) conflict("Too many current release rules to review.");
  const imported = new Map<string, typeof rows>();
  for (const row of rows) {
    if (!row.provenance || row.provenance.length > 4096) continue;
    try {
      const value: unknown = JSON.parse(row.provenance);
      if (!value || typeof value !== "object" || !("source" in value) || !("sourceId" in value) ||
          value.source !== "arr:radarr" || typeof value.sourceId !== "string") continue;
      const group = imported.get(value.sourceId) ?? [];
      group.push(row);
      imported.set(value.sourceId, group);
    } catch { continue; }
  }
  const matches = [];
  for (const mapped of incoming) {
    if (mapped.spec.mode !== "reject" || !mapped.spec.enabled) continue;
    const group = imported.get(mapped.sourceId);
    if (!group?.length) continue;
    if (group.length !== 1) conflict("Radarr release rule provenance is ambiguous.");
    const row = group[0]!;
    const current = await repo.get(row.id);
    if (!current?.spec) continue;
    const alternatives = current.spec.alternatives.filter(
      term => term.type !== "phrase" || term.value.toLowerCase() !== value.toLowerCase()
    );
    if (!alternatives.length || current.spec.alternatives.length !== alternatives.length + 1)
      continue;
    const spec = { ...current.spec, alternatives };
    if (JSON.stringify(spec) === JSON.stringify(mapped.spec))
      matches.push({ current, spec, provenance: row.provenance });
  }
  if (matches.length !== 1)
    conflict("Radarr must confirm removal of exactly one ignored phrase from one imported rule.");
  const change = matches[0]!;
  const digest = createHash("sha256").update(JSON.stringify({ location, value, change })).digest("hex");
  return { change, digest };
}

async function buildSelection(db: Db, donor: Donor) {
  const { snapshot } = donor;
  const movieRoots = await db
    .selectFrom("root_folders")
    .select("path")
    .where("domain", "=", "movie")
    .execute();
  const roots = new Set(movieRoots.map((row) => path.posix.normalize(row.path).replace(/\/$/, "")));
  const present = new Set(
    (await db.selectFrom("file_assets").select("path").execute()).map((row) => row.path)
  );
  const movies = await db
    .selectFrom("external_aliases")
    .innerJoin("movies", "movies.identity_id", "external_aliases.identity_id")
    .select(["external_aliases.value", "movies.identity_id"])
    .where("external_aliases.provider", "=", "tmdb")
    .where("external_aliases.namespace", "=", "movie")
    .execute();
  const aliases = Map.groupBy(movies, (row) => row.value);
  const candidates = snapshot.files
    .filter((row) => !present.has(row.donorPath))
    .sort((a, b) => a.donorPath.localeCompare(b.donorPath));
  if (
    new Set(candidates.map((row) => row.donorPath)).size !== candidates.length ||
    new Set(candidates.map((row) => row.externalId)).size !== candidates.length
  )
    conflict("Radarr reported ambiguous new movie paths.");
  if (candidates.length > 250) conflict("Review at most 250 new links at once.");
  const witnesses = [];
  const probes = new Map<string, StatResult>();
  for (const candidate of candidates) {
    const file = candidate.donorPath;
    const owners = aliases.get(candidate.externalId);
    if (
      candidate.domain !== "movie" ||
      owners?.length !== 1 ||
      !path.posix.isAbsolute(file) ||
      path.posix.normalize(file) !== file ||
      ![...roots].some((root) => root && file.startsWith(root + "/"))
    )
      conflict(
        "A new Radarr path has no exact movie identity or is outside registered movie roots."
      );
    const evidence = await inspectFile(file);
    if (!evidence || candidate.sizeBytes <= 0 || candidate.sizeBytes !== evidence.sizeBytes)
      conflict("A new Radarr file is unavailable or has a different size.");
    const editions = await db
      .selectFrom("movie_editions")
      .select("id")
      .where("movie_identity_id", "=", owners[0]!.identity_id)
      .where("is_default", "=", 1)
      .execute();
    if (editions.length !== 1) conflict("A selected Radarr movie has no unique default edition.");
    witnesses.push({
      candidate,
      identityId: owners[0]!.identity_id,
      editionId: editions[0]!.id,
      evidence,
    });
    probes.set(file, evidence);
  }
  const active = donor.restrictions.filter((row) => row.enabled !== false);
  const items: MigrationPlan["items"] = [];
  const ruleIds = new Set<string>();
  for (const row of active.sort((a, b) => Number(a.id) - Number(b.id))) {
    const mapped = mapArrReleaseRestriction(snapshot.source, row);
    if (mapped.unsupported || !mapped.rules.length)
      conflict("An active Radarr release restriction cannot be preserved exactly.");
    for (const payload of mapped.rules) {
      if (ruleIds.has(payload.sourceId)) conflict("Radarr supplied a duplicate release rule.");
      ruleIds.add(payload.sourceId);
      items.push({
        kind: "release-restriction",
        name: payload.spec.name,
        action: "create",
        provenance: "Radarr active release profile " + String(row.id),
        payload,
      });
    }
  }
  const selected: SourceSnapshot = {
    ...snapshot,
    files: candidates,
    items: [],
    rootFolders: [...roots].filter(Boolean),
  };
  const rulePlan: MigrationPlan = {
    source: snapshot.source,
    items,
    unsupported: [],
    conflicts: [],
  };
  const reviewedFiles = witnesses.map(({ candidate, ...witness }) => ({
    ...witness,
    candidate: {
      ...candidate,
      // The donor reader stamps each projection with the time it was read.
      mediaInfo: candidate.mediaInfo ? { ...candidate.mediaInfo, analyzedAt: undefined } : null,
    },
  }));
  const digest = createHash("sha256")
    .update(JSON.stringify({ source: snapshot.source, reviewedFiles, items }))
    .digest("hex");
  return { selected, rulePlan, digest, probes, witnesses };
}

export function registerRadarrLinksRules(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime,
  config: Pick<AppConfig, "allowPrivateHosts" | "dataDir" | "database">
) {
  const http = new SafeHttpClient({
    allowPrivateHosts: config.allowPrivateHosts,
    timeoutMs: 60_000,
  });
  function sourceBase(url: string): string {
    const address = new URL(url);
    if (
      !["http:", "https:"].includes(address.protocol) ||
      address.username ||
      address.password ||
      address.search ||
      address.hash
    )
      conflict("Use a Radarr address without credentials, query or fragment.");
    return url.replace(/\/+$/, "");
  }
  async function readRestrictions(base: string, apiKey: string): Promise<Donor["restrictions"]> {
    const response = await http.request(base + "/api/v3/releaseprofile", {
        headers: { "x-api-key": apiKey, accept: "application/json" },
    });
    const restrictions = response.json();
    if (
      !Array.isArray(restrictions) ||
      restrictions.length > 256 ||
      restrictions.some((row) => !row || typeof row !== "object" || Array.isArray(row))
    )
      conflict("Invalid Radarr release restriction inventory.");
    return restrictions;
  }
  async function readSource(base: string, apiKey: string): Promise<Donor> {
    const [snapshot, restrictions] = await Promise.all([
      readDonorFiles(http, { app: "radarr", url: base, apiKey }, { strictRadarrInventory: true }),
      readRestrictions(base, apiKey),
    ]);
    return { snapshot, restrictions };
  }
  async function backupBeforeApply() {
    const grant = await runtime.effectBroker.authorize("FILESYSTEM_WRITE", "migration.arr.backup");
    if (!grant.granted) throw new AppError(ErrorCode.EFFECT_DENIED, grant.reason, 503);
    return createBackup(db, config);
  }
  app.post(
    route + "/preview",
    { schema: { tags: ["migration"], body: previewSchema } },
    async (req) => {
      const scope = await currentAdminReadScope(req, db);
      const input = req.body as z.infer<typeof previewSchema>;
      const base = sourceBase(input.url);
      if (input.removeIgnoredPhrase) {
        const value = input.removeIgnoredPhrase;
        const { change, digest } = await reviewPhraseRemoval(db, base, await readRestrictions(base, input.apiKey), value);
        if ((await currentAdminReadScope(req, db)).key !== scope.key)
          conflict("Administrator changed during preview.");
        const id = randomUUID();
        const summary = {
          links: 0, files: [], rules: [],
          removedPhrase: { ruleName: change.current.name, value, remaining: change.spec.alternatives.map(term => term.value) },
        };
        await db.insertInto("migration_reports").values({
          id, source_app: "radarr", source_version: null, source_location: base,
          mode: phraseRemovalMode, plan: JSON.stringify({ scope: scope.key, summary }),
          plan_hash: digest, result: null, created_at: nowIso(),
        }).execute();
        return { reportId: id, ...summary };
      }
      const prepared = await buildSelection(db, await readSource(base, input.apiKey));
      if ((await currentAdminReadScope(req, db)).key !== scope.key)
        conflict("Administrator changed during preview.");
      const id = randomUUID();
      const summary = {
        links: prepared.witnesses.length,
        files: prepared.witnesses.map(({ candidate, identityId, editionId }) => ({
          path: candidate.donorPath,
          tmdbId: candidate.externalId,
          title: candidate.itemTitle,
          identityId,
          editionId,
        })),
        rules: prepared.rulePlan.items.map((item) => item.payload),
      };
      await db
        .insertInto("migration_reports")
        .values({
          id,
          source_app: "radarr",
          source_version: prepared.selected.source.version,
          source_location: prepared.selected.source.location,
          mode,
          plan: JSON.stringify({ scope: scope.key, summary }),
          plan_hash: prepared.digest,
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
      const readReview = (connection: Db) =>
        connection
          .selectFrom("migration_reports")
          .selectAll()
          .where("id", "=", reportId)
          .where("mode", "in", [mode, phraseRemovalMode])
          .executeTakeFirst();
      const review = await readReview(db);
      if (!review || JSON.parse(review.plan).scope !== scope.key)
        conflict("Select a preview from the current administrator.");
      if (review.result) return JSON.parse(review.result) as unknown;
      if (review.mode === phraseRemovalMode) {
        const value: string = JSON.parse(review.plan).summary.removedPhrase.value;
        await db.transaction().execute(authorize);
        const backup = await backupBeforeApply();
        const restrictions = await readRestrictions(sourceBase(review.source_location), apiKey);
        return db.transaction().execute(async trx => {
          await authorize(trx);
          return withReleaseRestrictionWrite(trx, async locked => {
            const current = await readReview(locked);
            if (!current || current.mode !== phraseRemovalMode || current.plan_hash !== review.plan_hash)
              conflict("The Radarr rule preview changed.");
            if (current.result) return JSON.parse(current.result) as unknown;
            const { change, digest } = await reviewPhraseRemoval(locked, review.source_location, restrictions, value);
            if (digest !== current.plan_hash) conflict("The Radarr rule changed. Preview again.");
            const finish = await beginConfigRestorePoint(locked, {
              operation: "migration.radarr.ignored-phrase-removal",
              selection: [{ table: "release_restrictions", ids: [change.current.id] }],
            });
            const updated = await new ReleaseRestrictionRepository(locked).update(
              change.current.id, change.current.version, change.spec
            );
            if (!updated) conflict("The Radarr rule changed. Preview again.");
            await new EventLog(locked).append("release.restriction.updated", {
              payload: { id: updated.id, version: updated.version, removedPhrase: value, reportId },
            });
            const restorePoint = await finish();
            const result = { reportId, backup: backup.name, linksCreated: 0, rulesCreated: 0,
              rulesAlreadyPresent: 0, rulesUpdated: 1, restorePoint };
            await locked.updateTable("migration_reports").set({ result: JSON.stringify(result) })
              .where("id", "=", reportId).execute();
            return result;
          });
        });
      }
      const donor = await readSource(review.source_location, apiKey);
      const check = await buildSelection(db, donor);
      if (check.digest !== review.plan_hash)
        conflict("Radarr or Mediarr changed since preview. Preview again.");
      await db.transaction().execute(authorize);
      const backup = await backupBeforeApply();
      return db.transaction().execute(async (trx) => {
        await authorize(trx);
        return withRepresentationWrite(trx, async (locked) => {
          const current = await readReview(locked);
          if (!current || JSON.parse(current.plan).scope !== scope.key)
            conflict("Preview changed.");
          if (current.result) return JSON.parse(current.result) as unknown;
          const prepared = await buildSelection(locked, donor);
          if (current.plan_hash !== prepared.digest)
            conflict("Reviewed movie files or release restrictions changed.");
          const reviewedMovieLinks = new Map(
            prepared.witnesses.map((w) => [
              w.candidate.donorPath,
              { identityId: w.identityId, editionId: w.editionId },
            ])
          );
          const recheck = async (file: string) => {
            const disk = await inspectFile(file);
            if (!disk || JSON.stringify(disk) !== JSON.stringify(prepared.probes.get(file)))
              conflict("A reviewed file changed during Apply.");
            return disk;
          };
          const files = await reconcileDonorFiles(locked, prepared.selected, {
            mode: "apply",
            reviewedMovieLinks,
            stat: recheck,
            rootExists: async (root) => prepared.selected.rootFolders.includes(root),
          });
          if (
            files.changes.linksCreated !== prepared.witnesses.length ||
            files.changes.assetsCreated !== prepared.witnesses.length
          )
            conflict("Movie link count changed during Apply.");
          const rules = await applyPlan(locked, prepared.rulePlan, runtime.secretBox, {
            beforeConfigurationMutation: (connection, items) =>
              beginMigrationConfigRestorePoint(connection, items, runtime.secretBox),
          });
          if (
            rules.failed.length ||
            rules.merged ||
            rules.created + rules.skipped !== prepared.rulePlan.items.length
          )
            conflict("The selected release rules could not be applied exactly.");
          for (const file of reviewedMovieLinks.keys()) await recheck(file);
          const result = {
            reportId,
            backup: backup.name,
            linksCreated: files.changes.linksCreated,
            rulesCreated: rules.created,
            rulesAlreadyPresent: rules.skipped,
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
