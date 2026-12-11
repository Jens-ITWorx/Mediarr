import { createHash, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import { containPath, type RegisteredRoot } from "@mediarr/workbench";
import { isWithinLibraryRoot } from "./libraryScan.js";
import {
  FILE_ASSET_REFERENCES,
  OTHER_FILE_ASSET_REFERENCES,
  STALE_GRACE_MS,
  findStaleFileRecords,
} from "./staleFileRecords.js";
import {
  assertIntegrityRepairActive,
  assertIntegrityRepairActor,
  integrityRepairReviewRequired,
} from "./integrityRepairAuthority.js";
import { RepairStepRefusedError, type IntegrityRepairClass } from "./integrityRepairExecutor.js";

const targetSchema = z.object({ assetId: z.string().uuid() }).strict();
type Target = z.infer<typeof targetSchema>;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const refused = () =>
  new RepairStepRefusedError(
    "The absent unreferenced record is no longer eligible; refresh Integrity"
  );

/** Targeted absence proof: no recursive inventory, symlinks, missing parents or remounted roots. */
export async function proveRecordAbsence(root: string, candidate: string, device: string) {
  if (!isWithinLibraryRoot(root, candidate) || path.resolve(root) === path.resolve(candidate))
    throw refused();
  const parents: Array<{
    path: string;
    dev: string;
    ino: string;
    ctimeNs: string;
    mtimeNs: string;
  }> = [];
  let current = path.resolve(root);
  const components = path
    .relative(current, path.dirname(path.resolve(candidate)))
    .split(path.sep)
    .filter(Boolean);
  for (const component of ["", ...components]) {
    if (component) current = path.join(current, component);
    const stat = await lstat(current, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || String(stat.dev) !== device)
      throw refused();
    parents.push({
      path: current,
      dev: stat.dev.toString(),
      ino: stat.ino.toString(),
      ctimeNs: stat.ctimeNs.toString(),
      mtimeNs: stat.mtimeNs.toString(),
    });
  }
  try {
    await lstat(candidate, { bigint: true });
    throw refused();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const parent of parents) {
    const stat = await lstat(parent.path, { bigint: true });
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      stat.dev.toString() !== parent.dev ||
      stat.ino.toString() !== parent.ino ||
      stat.ctimeNs.toString() !== parent.ctimeNs ||
      stat.mtimeNs.toString() !== parent.mtimeNs
    )
      throw refused();
  }
  return { version: 1, parents };
}

export function staleFileRecordRepair(options: {
  roots: () => RegisteredRoot[];
  authorize: (db: Db, op: string) => Promise<boolean>;
}): IntegrityRepairClass<Target> {
  const rootFor = (file: string) =>
    options
      .roots()
      .filter((r) => isWithinLibraryRoot(r.path, file))
      .sort((a, b) => b.path.length - a.path.length)[0];
  const evidence = async (db: Db, assetId: string) => {
    let query = db.selectFrom("file_assets").selectAll().where("id", "=", assetId);
    if (db.isTransaction && isPostgresDb(db)) query = query.forUpdate();
    const asset = await query.executeTakeFirst();
    if (
      !asset ||
      !asset.device_id ||
      !asset.inode ||
      Date.parse(asset.created_at) >= Date.now() - STALE_GRACE_MS ||
      !Number.isFinite(Date.parse(asset.created_at)) ||
      asset.post_processing_until
    )
      throw refused();
    const root = rootFor(asset.path);
    if (!root || root.kind !== "library") throw refused();
    if (Buffer.byteLength(JSON.stringify(asset)) > 2 * 1024 * 1024) throw refused();
    await containPath(asset.path, [root]).catch(() => {
      throw refused();
    });
    for (const [table, column] of FILE_ASSET_REFERENCES) {
      const rows =
        await sql`select 1 from ${sql.table(table)} where ${sql.ref(column)} = ${assetId} limit 1`.execute(
          db
        );
      if (rows.rows.length) throw refused();
    }
    for (const [table, column] of OTHER_FILE_ASSET_REFERENCES) {
      // Historical claims are retained evidence, never silently stripped by metadata retirement.
      const rows =
        await sql`select 1 from ${sql.table(table)} where ${sql.ref(column)} = ${assetId} limit 1`.execute(
          db
        );
      if (rows.rows.length) throw refused();
    }
    // An inventory identity also bound to any physical-file provenance is outside this first class.
    const physical = await db
      .selectFrom("physical_files")
      .select("id")
      .where("device_id", "=", asset.device_id)
      .where("inode", "=", asset.inode)
      .executeTakeFirst();
    if (physical) throw refused();
    const absence = await proveRecordAbsence(root.path, asset.path, asset.device_id).catch(() => {
      throw refused();
    });
    const adult = String(root.domain).toLowerCase().startsWith("adult");
    return {
      asset,
      absence,
      adult,
      rootRevision: digest(root),
      file: path.relative(root.path, asset.path).split(path.sep).join("/"),
      revision: digest({ asset, root, absence }),
    };
  };
  return {
    id: "stale-record.forget-absent-unreferenced",
    label: "Archive absent unused file record",
    description:
      "Archive one old unused inventory record after proving its file absent; no media bytes are changed.",
    effect: "database",
    targetSchema,
    async isAdult(target, db) {
      const row = await db
        .selectFrom("file_assets")
        .select("path")
        .where("id", "=", target.assetId)
        .executeTakeFirst();
      if (row) return String(rootFor(row.path)?.domain).toLowerCase().startsWith("adult");
      const receipt = await db
        .selectFrom("file_record_retirements")
        .select("private_scope")
        .where("file_asset_id", "=", target.assetId)
        .executeTakeFirst();
      return receipt?.private_scope === "adult";
    },
    async plan(target, ctx) {
      const e = await evidence(ctx.db, target.assetId).catch(() => {
        throw integrityRepairReviewRequired();
      });
      await assertIntegrityRepairActor(ctx.db, ctx.actorUserId, e.adult);
      return {
        revision: e.revision,
        resourceRef: null,
        title: `Archive absent unused file record ${e.file}`,
        summary: {
          file: e.file,
          fileAssetId: target.assetId,
          mediaBytesMutated: false,
          recoveryEvidenceRetained: true,
        },
        mutationOp: "integrity.stale-record.retire",
        steps: [
          {
            kind: "archive-absent-record",
            description: "Archive the exact inventory record; preserve all media bytes",
            params: {},
            preconditions: {
              revision: e.revision,
              absenceRequired: true,
              unreferencedRequired: true,
            },
          },
        ],
      };
    },
    async check(ctx) {
      const own = await ctx.db
        .selectFrom("file_record_retirements")
        .select(["file_asset_id", "revision"])
        .where("plan_id", "=", ctx.planId)
        .executeTakeFirst();
      if (
        own?.file_asset_id === ctx.target.assetId &&
        own.revision === ctx.step.preconditions.revision
      )
        return { state: "already_done", result: { status: "archived", mediaBytesMutated: false } };
      try {
        const e = await evidence(ctx.db, ctx.target.assetId);
        return e.revision === ctx.step.preconditions.revision
          ? { state: "ready" }
          : { state: "refused", reason: refused().message };
      } catch {
        return { state: "refused", reason: refused().message };
      }
    },
    async findings(scope, db) {
      const candidates = await findStaleFileRecords(db, 100, Date.now(), {
        includeMissing: true,
        excludeRoots: scope.adult
          ? []
          : options
              .roots()
              .filter((r) => String(r.domain).toLowerCase().startsWith("adult"))
              .map((r) => r.path),
      });
      const findings = [];
      for (const candidate of candidates.sample) {
        try {
          const e = await evidence(db, candidate.id);
          if (e.adult && !scope.adult) continue;
          findings.push({
            target: { assetId: candidate.id },
            title: e.file,
            detail: "Exact inventory record; no media bytes will be changed",
          });
        } catch {
          /* Unknown storage or references are held. */
        }
      }
      return findings;
    },
    async execute(ctx) {
      if (!ctx.withActiveTransaction) throw refused();
      return ctx.withActiveTransaction(async (trx) => {
        // Non-FK provenance writers cannot race the final absence of references on PostgreSQL.
        if (isPostgresDb(trx))
          for (const table of [
            ...new Set(
              [
                ...FILE_ASSET_REFERENCES,
                ...OTHER_FILE_ASSET_REFERENCES,
                ["physical_files", "id"] as const,
              ].map((r) => r[0])
            ),
          ].sort())
            await sql`lock table ${sql.table(table)} in share row exclusive mode`.execute(trx);
        const e = await evidence(trx, ctx.target.assetId);
        await assertIntegrityRepairActive(ctx, trx, e.adult);
        if (
          e.revision !== ctx.step.preconditions.revision ||
          !(await options.authorize(trx, "integrity.stale-record.retire"))
        )
          throw refused();
        // Authorization may await policy/credential work. Recheck authority, the exact root and
        // the complete parent/absence witness afterwards, immediately before metadata retirement.
        await assertIntegrityRepairActive(ctx, trx, e.adult);
        const finalRoot = rootFor(e.asset.path);
        if (!finalRoot || digest(finalRoot) !== e.rootRevision) throw refused();
        await containPath(e.asset.path, [finalRoot]).catch(() => {
          throw refused();
        });
        const finalAbsence = await proveRecordAbsence(
          finalRoot.path,
          e.asset.path,
          e.asset.device_id!
        ).catch(() => {
          throw refused();
        });
        if (digest(finalAbsence) !== digest(e.absence)) throw refused();
        // Filesystem changes after this final stat remain an OS race; no media bytes are changed.
        await trx
          .insertInto("file_record_retirements")
          .values({
            id: randomUUID(),
            file_asset_id: e.asset.id,
            plan_id: ctx.planId,
            revision: e.revision,
            actor_id: ctx.actorUserId!,
            private_scope: e.adult ? "adult" : "public",
            before_image: JSON.stringify(e.asset),
            absence_evidence: JSON.stringify(e.absence),
            retired_at: nowIso(),
          })
          .execute();
        const removed = await trx
          .deleteFrom("file_assets")
          .where("id", "=", e.asset.id)
          .where("updated_at", "=", e.asset.updated_at)
          .executeTakeFirst();
        if (Number(removed.numDeletedRows) !== 1) throw refused();
        return { status: "archived", mediaBytesMutated: false, recoveryEvidenceRetained: true };
      });
    },
  };
}
