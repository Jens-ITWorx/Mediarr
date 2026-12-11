import { createHash, randomUUID } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, nowIso, type Db } from "@mediarr/database";
import { QUALITIES, validateQualityGroups, validateSizeLimit } from "@mediarr/release-engine";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ARR_QUALITY_BASES_APPLY } from "../effects/observeConfigImport.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminArrQualityBasisWrite } from "../services/currentAdminDatabaseWrite.js";
import { beginConfigRestorePoint } from "../services/configRestorePoints.js";
import type { Runtime } from "../services/runtime.js";

const previewMode = "quality-bases-preview";
const source = "arr-native-quality-bases";
const quality = z.enum(QUALITIES);
const basis = z.strictObject({
  name: z.string().trim().min(1).max(128),
  allowed: z.array(quality).min(1).max(QUALITIES.length),
  qualityGroups: z
    .array(z.array(quality).min(1).max(QUALITIES.length))
    .min(1)
    .max(QUALITIES.length)
    .nullable()
    .default(null),
  cutoff: quality,
  sizeLimits: z.partialRecord(quality, z.unknown()).default({}),
});
const previewBody = z.strictObject({ profiles: z.array(basis).min(1).max(25) });
const applyBody = z.strictObject({
  reportId: z.string().uuid(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
});
const storedPreview = z.strictObject({
  scope: z.string().regex(/^[a-f0-9]{64}$/),
  profiles: previewBody.shape.profiles,
});

function conflict(message: string): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}

function normalizedProfiles(input: z.infer<typeof previewBody>["profiles"]) {
  const names = new Set<string>();
  return input.map((profile) => {
    const key = profile.name.normalize("NFKC").toLowerCase();
    if (names.has(key)) conflict("Quality basis names must be distinct.");
    names.add(key);
    const allowed = new Set(profile.allowed);
    if (allowed.size !== profile.allowed.length || !allowed.has(profile.cutoff))
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        "The cutoff and every allowed quality must be valid and unique.",
        400
      );
    try {
      const qualityGroups = validateQualityGroups(profile.qualityGroups);
      const sizeLimits = Object.fromEntries(
        Object.entries(profile.sizeLimits).map(([name, value]) => {
          if (!allowed.has(quality.parse(name)))
            throw new Error("A size limit must target an allowed quality.");
          return [name, validateSizeLimit(value)];
        })
      );
      return { ...profile, qualityGroups, sizeLimits };
    } catch (error) {
      throw new AppError(ErrorCode.VALIDATION_FAILED, (error as Error).message, 400);
    }
  });
}

async function assertAvailableBases(db: Db, profiles: readonly { name: string }[]) {
  const current = await db
    .selectFrom("quality_profiles")
    .select(["name", "created_at"])
    .orderBy("created_at")
    .execute();
  if (!current.length)
    conflict("An existing default quality profile is required before staging bases.");
  const names = new Set(current.map((row) => row.name.normalize("NFKC").toLowerCase()));
  if (profiles.some((profile) => names.has(profile.name.normalize("NFKC").toLowerCase())))
    conflict("A quality basis name already exists. Choose a new name and preview again.");
  return current.at(-1)!.created_at;
}

/** Appends after the existing TEXT order, including legacy UTC strings without milliseconds. */
function appendTimestamp(latest: string): string {
  const now = nowIso();
  if (now > latest) return now;
  const wallTime = /^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})/.exec(latest)?.[1];
  const milliseconds = wallTime ? Date.parse(wallTime + "Z") : NaN;
  if (!Number.isFinite(milliseconds))
    conflict(
      "The existing quality profile order cannot be preserved. Review its timestamps first."
    );
  const next = new Date(milliseconds + 1000).toISOString();
  if (next <= latest)
    conflict(
      "The existing quality profile order cannot be preserved. Review its timestamps first."
    );
  return next;
}

function digestFor(reportId: string, plan: string): string {
  return createHash("sha256")
    .update(JSON.stringify([source, reportId, plan]))
    .digest("hex");
}

export function registerArrQualityBasisRoutes(app: FastifyInstance, db: Db, runtime: Runtime) {
  app.post(
    "/migration/arr/quality-bases/preview",
    { schema: { body: previewBody, tags: ["migration"] } },
    async (req) => {
      const scope = await currentAdminReadScope(req, db);
      const profiles = normalizedProfiles((req.body as z.infer<typeof previewBody>).profiles);
      await assertAvailableBases(db, profiles);
      const reportId = randomUUID();
      const plan = JSON.stringify({ scope: scope.key, profiles });
      const digest = digestFor(reportId, plan);
      await db.transaction().execute(async (trx) => {
        if ((await currentAdminReadScope(req, trx)).key !== scope.key)
          throw new AppError(
            ErrorCode.FORBIDDEN,
            "Current administrator review scope changed.",
            403
          );
        await trx
          .insertInto("migration_reports")
          .values({
            id: reportId,
            source_app: source,
            source_version: "1",
            source_location: source,
            mode: previewMode,
            plan,
            result: null,
            plan_hash: digest,
            created_at: nowIso(),
          })
          .execute();
      });
      return { reportId, digest, profiles };
    }
  );

  app.post(
    "/migration/arr/quality-bases/apply",
    { schema: { body: applyBody, tags: ["migration"] } },
    async (req) => {
      const { reportId, digest } = req.body as z.infer<typeof applyBody>;
      const authorize = currentAdminArrQualityBasisWrite(req, runtime);
      return db.transaction().execute(async (trx) => {
        await authorize(trx);
        let query = trx
          .selectFrom("migration_reports")
          .selectAll()
          .where("id", "=", reportId)
          .where("source_app", "=", source)
          .where("source_location", "=", source)
          .where("mode", "=", previewMode);
        if (isPostgresDb(trx)) query = query.forUpdate();
        const review = await query.executeTakeFirst();
        if (!review || review.plan_hash !== digest || digestFor(reportId, review.plan) !== digest)
          conflict("Quality basis preview is missing or changed. Preview again.");
        const plan = storedPreview.parse(JSON.parse(review.plan));
        if ((await currentAdminReadScope(req, trx)).key !== plan.scope)
          throw new AppError(
            ErrorCode.FORBIDDEN,
            "Current administrator review scope changed.",
            403
          );
        if (review.result) return JSON.parse(review.result);
        const bases = normalizedProfiles(plan.profiles);
        const profiles = bases.map((profile) => ({ id: randomUUID(), name: profile.name }));
        const finishRestore = await beginConfigRestorePoint(trx, {
          operation: ARR_QUALITY_BASES_APPLY,
          selection: [{ table: "quality_profiles", ids: profiles.map((profile) => profile.id) }],
        });
        const createdAt = appendTimestamp(await assertAvailableBases(trx, bases));
        await trx
          .insertInto("quality_profiles")
          .values(
            bases.map((base, index) => ({
              ...profiles[index]!,
              items: JSON.stringify(base.allowed),
              quality_groups: base.qualityGroups ? JSON.stringify(base.qualityGroups) : null,
              cutoff: base.cutoff,
              size_limits: JSON.stringify(base.sizeLimits),
              upgrades_allowed: 0,
              min_format_score: 0,
              cutoff_format_score: null,
              format_scores: "{}",
              created_at: createdAt,
              updated_at: createdAt,
            }))
          )
          .execute();
        const restorePointId = await finishRestore();
        if (!restorePointId) throw new Error("Quality basis restore point was not recorded");
        const result = { reportId, digest, restorePointId, profiles };
        await trx
          .updateTable("migration_reports")
          .set({ result: JSON.stringify(result) })
          .where("id", "=", reportId)
          .execute();
        return result;
      });
    }
  );
}
