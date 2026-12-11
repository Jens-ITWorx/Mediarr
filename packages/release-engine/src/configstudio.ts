import { createHash, randomUUID } from "node:crypto";
import type { ConfigDocsTable, Db } from "@mediarr/database";
import { nowIso, sql } from "@mediarr/database";
import { validateCustomFormatSpec, type CustomFormatSpec } from "./formats.js";
import { normalizeArrCustomFormat } from "./format-normalizer.js";

/**
 * Desired-state Config Studio for custom formats (the first managed kind). A config document is
 * the desired list of custom formats; plan() produces a semantic diff against the live tables,
 * apply() executes it transactionally and versions the document, rollback() re-applies an older
 * version. Provenance (manual/trash/import + source detail) is mandatory.
 */

export interface DesiredCustomFormat {
  name: string;
  spec: CustomFormatSpec;
  mediaDomains?: string[] | null;
  trashId?: string | null;
}

export interface ConfigPlanChange {
  op: "add" | "update" | "remove";
  name: string;
  /** field-level detail for updates */
  fields?: string[];
}

export interface ConfigPlan {
  kind: "custom-formats";
  changes: ConfigPlanChange[];
  unchanged: string[];
}

export class ConfigStudio {
  constructor(private readonly db: Db, private readonly beforeMutation?: (trx: Db) => Promise<() => Promise<unknown>>) {}

  /** Semantic diff: desired custom formats vs the live table. Pure read — safe to preview. */
  async plan(desired: DesiredCustomFormat[]): Promise<ConfigPlan> {
    validateDesiredFormats(desired);
    const live = await this.db.selectFrom("custom_formats").selectAll().execute();
    const liveByName = new Map(live.map((f) => [f.name, f]));
    const desiredNames = new Set(desired.map((d) => d.name));

    const changes: ConfigPlanChange[] = [];
    const unchanged: string[] = [];

    for (const want of desired) {
      const existing = liveByName.get(want.name);
      if (!existing) {
        changes.push({ op: "add", name: want.name });
        continue;
      }
      const fields: string[] = [];
      if (canonical(JSON.parse(existing.spec)) !== canonical(want.spec)) fields.push("spec");
      const existingDomains = existing.media_domains
        ? (JSON.parse(existing.media_domains) as string[])
        : null;
      if (canonical(existingDomains) !== canonical(want.mediaDomains ?? null))
        fields.push("mediaDomains");
      if ((existing.trash_id ?? null) !== (want.trashId ?? null)) fields.push("trashId");
      if (fields.length > 0) changes.push({ op: "update", name: want.name, fields });
      else unchanged.push(want.name);
    }
    for (const liveFormat of live) {
      if (!desiredNames.has(liveFormat.name)) changes.push({ op: "remove", name: liveFormat.name });
    }
    return { kind: "custom-formats", changes, unchanged };
  }

  /** Applies a desired state, versioning the document. Returns the plan that was executed. */
  async apply(
    desired: DesiredCustomFormat[],
    provenance: FormatProvenance,
    expectedVersion?: number
  ): Promise<{ plan: ConfigPlan; version: number }> {
    validateDesiredFormats(desired);
    return this.db.transaction().execute(async (trx) => {
      await lockCustomFormats(trx);
      const latest = await currentFormatVersion(trx);
      if (expectedVersion !== undefined && latest !== expectedVersion)
        throw new ConfigConflictError();
      const finishEvidence = await this.beforeMutation?.(trx);
      const plan = await new ConfigStudio(trx).plan(desired);
      const profiles = await trx
        .selectFrom("quality_profiles")
        .select(["name", "format_scores"])
        .execute();
      for (const change of plan.changes.filter((c) => c.op === "remove")) {
        const existing = await trx
          .selectFrom("custom_formats")
          .select("id")
          .where("name", "=", change.name)
          .executeTakeFirstOrThrow();
        for (const profile of profiles) {
          const scores = JSON.parse(profile.format_scores) as Record<string, number>;
          if (Object.hasOwn(scores, existing.id) || Object.hasOwn(scores, change.name))
            throw new Error(
              `Cannot remove ${change.name}: quality profile ${profile.name} references it`
            );
        }
      }
      const now = nowIso();

      for (const change of plan.changes) {
        const want = desired.find((d) => d.name === change.name);
        if (change.op === "remove") {
          await trx.deleteFrom("custom_formats").where("name", "=", change.name).execute();
        } else if (change.op === "add" && want) {
          await trx
            .insertInto("custom_formats")
            .values({
              id: randomUUID(),
              name: want.name,
              spec: JSON.stringify(want.spec),
              media_domains: want.mediaDomains ? JSON.stringify(want.mediaDomains) : null,
              trash_id: want.trashId ?? null,
              created_at: now,
              updated_at: now,
            })
            .execute();
        } else if (change.op === "update" && want) {
          await trx
            .updateTable("custom_formats")
            .set({
              spec: JSON.stringify(want.spec),
              media_domains: want.mediaDomains ? JSON.stringify(want.mediaDomains) : null,
              trash_id: want.trashId ?? null,
              updated_at: now,
            })
            .where("name", "=", change.name)
            .execute();
        }
      }

      const version = await recordCustomFormatRevision(trx, provenance);
      await finishEvidence?.();
      return { plan, version };
    });
  }

  async history(): Promise<ConfigDocsTable[]> {
    return this.db
      .selectFrom("config_docs")
      .selectAll()
      .where("kind", "=", "custom-formats")
      .orderBy("version", "desc")
      .execute();
  }

  /** Re-applies an older version's desired state as a new version (nothing is ever lost). */
  async rollback(
    toVersion: number,
    expectedVersion?: number
  ): Promise<{ plan: ConfigPlan; version: number }> {
    const doc = await this.db
      .selectFrom("config_docs")
      .selectAll()
      .where("kind", "=", "custom-formats")
      .where("version", "=", toVersion)
      .executeTakeFirst();
    if (!doc) throw new Error(`No custom-formats config version ${toVersion}`);
    const desired = JSON.parse(doc.content) as DesiredCustomFormat[];
    return this.apply(
      desired,
      { source: "rollback", sourceDetail: `version ${toVersion}` },
      expectedVersion
    );
  }
}

/**
 * TRaSH-Guides custom-format JSON → Mediarr spec mapping. TRaSH publishes formats as JSON with
 * `specifications` entries; the supported implementations map onto our condition types, and
 * unsupported ones are reported (never silently dropped).
 */
export interface TrashFormat {
  sourceApp?: "radarr" | "sonarr";
  trash_id: string;
  name: string;
  specifications?: {
    name: string;
    implementation: string;
    negate?: boolean;
    required?: boolean;
    fields?: { value?: unknown } | { name: string; value?: unknown }[];
  }[];
}

export function mapTrashFormat(trash: TrashFormat): {
  format: DesiredCustomFormat | null;
  unsupported: string[];
} {
  const { spec, unsupported } = normalizeArrCustomFormat(trash);
  return { format: spec ? { name: trash.name, spec, trashId: trash.trash_id } : null, unsupported };
}

export class ConfigConflictError extends Error {
  constructor() {
    super("Custom formats changed since this preview; reload before saving");
  }
}
export type FormatProvenance = {
  source: "manual" | "trash" | "import" | "rollback";
  sourceDetail?: string;
  comment?: string;
};

/** Call inside the enclosing transaction, before reading any formats or profile references. */
export async function lockCustomFormats(db: Db): Promise<void> {
  await db
    .insertInto("app_settings")
    .values({ key: "config.customFormatsLock", value: "1", updated_at: nowIso() })
    .onConflict((oc) => oc.column("key").doNothing())
    .execute();
  await db
    .updateTable("app_settings")
    .set({ value: sql.ref("value") })
    .where("key", "=", "config.customFormatsLock")
    .execute();
}
export async function currentFormatVersion(db: Db): Promise<number> {
  const row = await db
    .selectFrom("config_docs")
    .select((eb) => eb.fn.max("version").as("v"))
    .where("kind", "=", "custom-formats")
    .executeTakeFirst();
  return Number(row?.v) || 0;
}
/** Caller holds the shared lock; snapshot and all corresponding writes commit together. */
export async function recordCustomFormatRevision(
  db: Db,
  provenance: FormatProvenance
): Promise<number> {
  const rows = await db.selectFrom("custom_formats").selectAll().orderBy("name").execute();
  const content = rows.map((f) => ({
    name: f.name,
    spec: JSON.parse(f.spec) as unknown,
    mediaDomains: f.media_domains ? (JSON.parse(f.media_domains) as unknown) : null,
    trashId: f.trash_id,
  }));
  const version = (await currentFormatVersion(db)) + 1;
  const now = nowIso();
  await db
    .insertInto("config_docs")
    .values({
      id: randomUUID(),
      kind: "custom-formats",
      version,
      content: JSON.stringify(content),
      source: provenance.source,
      source_detail: provenance.sourceDetail ?? null,
      comment: provenance.comment ?? null,
      applied_at: now,
      created_at: now,
    })
    .execute();
  return version;
}
export function validateDesiredFormats(desired: DesiredCustomFormat[]): void {
  if (!Array.isArray(desired) || desired.length > 2000)
    throw new Error("Expected at most 2000 custom formats");
  const names = new Set<string>();
  for (const format of desired) {
    if (
      !format ||
      typeof format.name !== "string" ||
      !format.name.trim() ||
      format.name.length > 200
    )
      throw new Error("Custom format name must contain 1�200 characters");
    if (names.has(format.name)) throw new Error(`Duplicate custom format name: ${format.name}`);
    names.add(format.name);
    validateCustomFormatSpec(format.spec);
    if (
      format.mediaDomains != null &&
      (!Array.isArray(format.mediaDomains) ||
        format.mediaDomains.length === 0 ||
        format.mediaDomains.some(
          (d) =>
            typeof d !== "string" ||
            !["movie", "series", "anime", "music", "book", "audiobook", "comic", "adult", "other"].includes(d)
        ))
    )
      throw new Error(`Invalid media domains for ${format.name}`);
  }
}

function canonical(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(sortKeys(value)))
    .digest("hex");
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, sortKeys(v)])
    );
  }
  return value;
}
