import path from "node:path";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { parseGeneratedFulfillment } from "./generated-fulfillment.js";
import {
  assertRetiredOriginalImports,
  type CompletedGeneratedEvidence,
  type RetiredImportEvidence,
} from "./retired-import-readiness.js";

const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const bytes = (db: Db, column: string) =>
  isPostgresDb(db)
    ? sql<number>`octet_length(coalesce(${sql.ref(column)}, ''))`
    : sql<number>`length(cast(coalesce(${sql.ref(column)}, '') as blob))`;
const bounded = (db: Db, column: string, max: number) =>
  sql<
    string | null
  >`case when ${bytes(db, column)} <= ${max} then ${sql.ref(column)} else null end`;
const timestamp = (value: string | null) =>
  value !== null && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

/** Readiness only: do not reinterpret historical bindings or claim receipt/object verification. */
export async function assertAudiobookMetadataImportsWritable(
  db: Db,
  editionId: string,
  held: () => Error
): Promise<void> {
  let after: string | undefined,
    payloadBytes = 0,
    sources = 0;
  const retired: RetiredImportEvidence[] = [],
    generated: CompletedGeneratedEvidence[] = [];
  for (let count = 0; count <= 32; count++) {
    let query = db
      .selectFrom("audiobook_import_fulfillments as i")
      .leftJoin("import_plans as p", "p.id", "i.plan_id")
      .leftJoin("audiobook_representations as r", "r.id", "i.representation_id")
      .select([
        bounded(db, "i.plan_id", 36).as("id"),
        bounded(db, "i.status", 32).as("status"),
        bounded(db, "i.completed_at", 40).as("completed"),
        bounded(db, "i.representation_id", 36).as("representationId"),
        bounded(db, "p.status", 32).as("planStatus"),
        bounded(db, "p.completed_at", 40).as("planCompleted"),
        bounded(db, "r.edition_identity_id", 36).as("repEdition"),
        bounded(db, "r.source", 32).as("source"),
        sql<number>`case when r.id is null then 1 else 0 end`.as("absent"),
        sql<
          string | null
        >`case when i.status = 'completed' and ${count} < 32 and ${bytes(db, "i.payload")} <= ${Math.min(262144, 1_048_576 - payloadBytes)} then i.payload else null end`.as(
          "payload"
        ),
      ])
      .where("i.edition_identity_id", "=", editionId)
      .orderBy("i.plan_id")
      .limit(1);
    if (after !== undefined) query = query.where("i.plan_id", ">", after);
    const row = await query.executeTakeFirst();
    if (!row) break;
    if (
      count === 32 ||
      !uuid(row.id) ||
      row.status !== "completed" ||
      !uuid(row.representationId) ||
      row.planStatus !== "completed" ||
      !timestamp(row.completed) ||
      !timestamp(row.planCompleted) ||
      !row.payload ||
      (payloadBytes += Buffer.byteLength(row.payload)) > 1_048_576
    )
      throw held();
    try {
      const payload: unknown = JSON.parse(row.payload);
      if (!object(payload)) throw held();
      if (Object.hasOwn(payload, "purpose")) {
        const parsed = parseGeneratedFulfillment(row.payload);
        sources += parsed.generation.sources.length;
        if (row.repEdition !== editionId || row.source !== "generated" || sources > 4096)
          throw held();
        generated.push({ planId: row.id, representationId: row.representationId, payload: parsed });
      } else {
        if (
          Object.hasOwn(payload, "generation") ||
          (row.absent !== 1 && (row.repEdition !== editionId || row.source !== "acquired")) ||
          payload.version !== 1 ||
          (Object.hasOwn(payload, "bindingVersion") && payload.bindingVersion !== 2) ||
          typeof payload.binding !== "string" ||
          !payload.binding.trim() ||
          !Array.isArray(payload.parts) ||
          !payload.parts.length ||
          payload.parts.length > 4096 ||
          !Array.isArray(payload.targets) ||
          payload.targets.length < payload.parts.length ||
          payload.targets.length > 4099 ||
          !payload.targets.every(
            (t) => object(t) && typeof t.targetPath === "string" && t.targetPath.length > 0
          )
        )
          throw held();
        if (row.absent === 1)
          retired.push({ planId: row.id, representationId: row.representationId, payload });
        const targets = new Set(
          (payload.targets as { targetPath: string }[]).map((t) => path.resolve(t.targetPath))
        );
        if (
          targets.size !== payload.targets.length ||
          !payload.parts.every(
            (p) => object(p) && typeof p.target === "string" && targets.has(path.resolve(p.target))
          )
        )
          throw held();
      }
    } catch {
      throw held();
    }
    after = row.id;
  }
  try {
    await assertRetiredOriginalImports(db, editionId, retired, generated, {
      remainingBytes: 1_048_576 - payloadBytes,
    });
  } catch {
    throw held();
  }
}
