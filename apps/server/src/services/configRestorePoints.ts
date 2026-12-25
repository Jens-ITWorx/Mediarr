import { comicArchivePolicySchema } from "@mediarr/contracts/requests/comic-archive-policy";
import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, lockBookIsbnWrite, nowIso, sql, type Db } from "@mediarr/database";
import { withRepresentationWrite, RepresentationProfileRepository } from "@mediarr/domain";
import {
  lockCustomFormats,
  recordCustomFormatRevision,
  validateDesiredFormats,
  validateQualityGroups,
  QUALITIES,
  validateReleaseRestrictionSpec,
  ReleaseRestrictionRepository,
  withReleaseRestrictionWrite,
  parseTagProfileRules,
  TAG_PROFILE_RULES_SETTING,
} from "@mediarr/release-engine";
import { NAMING_COLON_KEYS, NAMING_MULTI_EPISODE_KEY, NamingEngine, parseColonPolicy, parseMultiEpisodeStyle } from "@mediarr/naming";
import type { SecretBox } from "@mediarr/config";
import { z } from "zod";
import { sealColumn, sealSettings } from "./secret-fields.js";
import type { PlanItem } from "@mediarr/migration";
import { readAudioProfilePolicy } from "./audioProfilePolicy.js";
import { validateCanonicalProfileScores } from "./profileScoreWrite.js";
import { fields as delayProfileFields } from "@mediarr/contracts/requests/delayProfiles";
import { profile as subtitleProfileFields } from "@mediarr/contracts/requests/subtitleProfiles";
import { proveCreatedConfigurationRemovals } from "./configRestoreReferences.js";
import { validateTagLabel } from "./compat.js";

/** Private immutable evidence, never exposed by config export or the custom-format history API. */
export const CONFIG_RESTORE_KIND = "configuration-restore-point";
export const SEALED_CONFIG_RESTORE_KIND = "configuration-restore-point-sealed";
export const CONFIG_RESTORE_NAMING_KEYS = [
  "movieFile",
  "movieFolder",
  "movieFileMerged",
  "episodeFile",
  "dailyEpisodeFile",
  "animeEpisodeFile",
  "seriesFolder",
  "seasonFolder",
  "specialsFolder",
  "authorFolder",
  "bookFile",
  "artistFolder",
  "albumFolder",
  "trackFile",
  "multiDiscTrackFile",
  "movieColon",
  "episodeColon",
  "multiEpisodeStyle",
].map((key) => `naming.${key}`);
const KINDS = [CONFIG_RESTORE_KIND, SEALED_CONFIG_RESTORE_KIND];
const MAX_ROWS = 2000,
  MAX_BYTES = 4 * 1024 ** 2,
  MAX_POINTS = 32;
const definitions = {
  quality_profiles:
    "id name items quality_groups audio_policy comic_policy cutoff upgrades_allowed min_format_score cutoff_format_score format_scores size_limits created_at updated_at",
  custom_formats: "id name spec media_domains trash_id created_at updated_at",
  delay_profiles:
    "id name preferred_protocol torrent_delay_minutes usenet_delay_minutes bypass_above_format_score bypass_if_highest_quality created_at media_domains tag_ids",
  app_settings: "key value updated_at",
  indexers:
    "id name protocol enabled priority url api_key categories definition_id settings request_delay_ms rate_limit_per_hour query_limit_per_day grab_limit_per_day minimum_seeders seed_ratio seed_time_minutes pack_seed_time_minutes proxy disabled_domains reenable_at created_at updated_at",
  download_clients:
    "id name kind enabled priority host port use_ssl url_base username password api_key category settings created_at updated_at",
  language_profiles: "id name requirements audio_exclusions equivalences created_at __revision",
  compat_tags: "id label created_at",
  release_restrictions:
    "id name enabled mode scope_type scope_id alternatives preference_score version provenance created_at updated_at",
  representation_profiles: "id name domain slots is_default created_at updated_at",
} as const;
export type RestoreTable = keyof typeof definitions;
const tableSchema = z.enum([
  "quality_profiles",
  "custom_formats",
  "delay_profiles",
  "app_settings",
  "indexers",
  "download_clients",
  "language_profiles",
  "compat_tags",
  "release_restrictions",
  "representation_profiles",
]);
const rowSchema = z.record(z.string(), z.union([z.string(), z.number().finite(), z.null()]));
type Row = z.infer<typeof rowSchema>;
const cellSchema = z
  .object({
    table: tableSchema,
    key: z.string().min(1).max(512),
    before: rowSchema.nullable(),
    after: rowSchema.nullable(),
  })
  .strict();
const dependencySchema = z
  .object({
    table: z.union([tableSchema, z.literal("root_folders")]),
    key: z.string(),
    digest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
  })
  .strict();
const pointSchema = z
  .object({
    version: z.literal(1),
    operation: z.string().max(160),
    scope: z.literal("configuration-only"),
    cells: z.array(cellSchema).max(MAX_ROWS),
    dependencies: z.array(dependencySchema).max(MAX_ROWS * 2),
    context: z.boolean(),
    keyFingerprint: z.string().nullable(),
  })
  .strict();
type Point = z.infer<typeof pointSchema>;
export interface ConfigRestoreSelection {
  table: RestoreTable;
  ids?: string[];
  names?: string[];
  all?: boolean;
}
export interface ConfigRestoreOptions {
  operation: string;
  selection: ConfigRestoreSelection[];
  context?: boolean;
  cipher?: SecretBox;
}
async function lockNativeConfiguration(db: Db, tables: readonly RestoreTable[]) {
  if (tables.includes("compat_tags") || tables.includes("representation_profiles"))
    await withRepresentationWrite(db, async () => {});
  if (tables.includes("release_restrictions"))
    await withReleaseRestrictionWrite(db, async () => {});
  for (const key of [
    ...(tables.includes("language_profiles") ? ["subtitles.profile.write-lock"] : []),
    ...(tables.includes("delay_profiles") ? ["delay.profiles.revision"] : []),
  ]) {
    await db
      .insertInto("app_settings")
      .values({ key, value: "initial", updated_at: nowIso() })
      .onConflict((oc) => oc.column("key").doNothing())
      .execute();
    await db
      .updateTable("app_settings")
      .set({ value: sql.ref("value") })
      .where("key", "=", key)
      .execute();
  }
}
function conflict(message: string): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "undefined";
}
const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const keyColumn = (table: RestoreTable) => (table === "app_settings" ? "key" : "id");
const connection = (table: RestoreTable) => table === "indexers" || table === "download_clients";
function allowedSetting(key: string): boolean {
  return (
    CONFIG_RESTORE_NAMING_KEYS.includes(key) ||
    key === "delay.activeProfileId" ||
    key === TAG_PROFILE_RULES_SETTING ||
    /^subtitles\.defaultProfile\.(movie|series)$/.test(key) ||
    /^policy\.profile\.archived:[0-9a-f-]{36}$/.test(key)
  );
}
function validateRow(table: RestoreTable, key: string, row: Row | null): void {
  if (!row) return;
  if (String(row[keyColumn(table)]) !== key || (table === "app_settings" && !allowedSetting(key)))
    conflict("Invalid configuration restore evidence.");
  if (Object.keys(row).some((column) => !definitions[table].split(" ").includes(column)))
    conflict("Invalid restore column.");
}
/** Open envelopes only inside an encrypted point. Rotation then needs to rekey one outer envelope. */
function normalizeRow(table: RestoreTable, row: Row, cipher?: SecretBox): Row {
  if (!connection(table)) return row;
  if (!cipher) conflict("A deployment encryption key is required for connection restore points.");
  const result = { ...row };
  for (const column of ["password", "api_key"])
    if (typeof result[column] === "string") result[column] = cipher.decrypt(result[column]);
  if (typeof result.settings === "string")
    result.settings = canonical(cipher.decryptFields(JSON.parse(result.settings)));
  return result;
}
function sealedRow(table: RestoreTable, row: Row, cipher?: SecretBox): Row {
  if (!connection(table)) return row;
  if (!cipher) conflict("The restore point encryption key is unavailable.");
  const result = { ...row };
  for (const column of ["password", "api_key"])
    if (typeof result[column] === "string") result[column] = sealColumn(result[column], cipher);
  if (typeof result.settings === "string")
    result.settings = sealSettings(JSON.parse(result.settings), cipher);
  return result;
}
async function rows(db: Db, selection: ConfigRestoreSelection, cipher?: SecretBox): Promise<Row[]> {
  if (!selection.all && !selection.ids?.length && !selection.names?.length) return [];
  if (selection.all && connection(selection.table))
    conflict("Connection restore capture must select exact configured rows.");
  if ((selection.ids?.length ?? 0) + (selection.names?.length ?? 0) > MAX_ROWS)
    conflict("Restore point selection exceeds the bounded batch budget.");
  const predicates = [];
  if (selection.ids?.length)
    predicates.push(sql`${sql.ref(keyColumn(selection.table))} in (${sql.join(selection.ids)})`);
  if (selection.names?.length && selection.table !== "app_settings")
    predicates.push(
      sql`${sql.ref(selection.table === "compat_tags" ? "label" : "name")} in (${sql.join(selection.names)})`
    );
  const filter = selection.all
    ? sql`1=1`
    : predicates.length
      ? sql`(${sql.join(predicates, sql` or `)})`
      : sql`1=0`;
  const result =
    await sql<Row>`select *${selection.table === "language_profiles" ? sql`,coalesce((select value from app_settings where key='subtitles.profile.revision:' || language_profiles.id),'initial') as __revision` : sql``} from ${sql.table(selection.table)} where ${filter} order by ${sql.ref(keyColumn(selection.table))} limit ${MAX_ROWS + 1} ${db.isTransaction && isPostgresDb(db) ? sql`for update` : sql``}`.execute(
      db
    );
  if (result.rows.length > MAX_ROWS)
    conflict("Restore point selection exceeds the bounded batch budget.");
  return result.rows.map((row) => {
    validateRow(selection.table, String(row[keyColumn(selection.table)]), row);
    return normalizeRow(selection.table, row, cipher);
  });
}
async function readCell(
  db: Db,
  table: RestoreTable,
  key: string,
  cipher?: SecretBox
): Promise<Row | null> {
  return (await rows(db, { table, ids: [key] }, cipher))[0] ?? null;
}
function formatIds(row: Row | null): string[] {
  if (!row || typeof row.format_scores !== "string") return [];
  const scores: unknown = JSON.parse(row.format_scores);
  if (!scores || typeof scores !== "object" || Array.isArray(scores))
    conflict("Invalid profile dependency evidence.");
  return Object.keys(scores);
}
async function dependencies(
  db: Db,
  cells: Point["cells"],
  cipher?: SecretBox
): Promise<Point["dependencies"]> {
  const touched = new Set(cells.map((cell) => `${cell.table}:${cell.key}`));
  const result = new Map<string, Point["dependencies"][number]>();
  const remember = async (table: RestoreTable, key: string) => {
    if (touched.has(`${table}:${key}`)) return;
    const row = await readCell(db, table, key, cipher);
    result.set(`${table}:${key}`, { table, key, digest: row === null ? null : digest(row) });
  };
  for (const cell of cells) {
    const row = cell.before;
    if (!row) continue;
    if (cell.table === "representation_profiles") {
      const slots = z
        .array(
          z
            .object({
              qualityProfileId: z.string().nullable(),
              rootFolderId: z.string().nullable(),
              lifecycle: z
                .object({ subtitleProfileId: z.string().nullable().optional() })
                .passthrough()
                .optional(),
            })
            .passthrough()
        )
        .max(2000)
        .parse(JSON.parse(String(row.slots)));
      for (const slot of slots) {
        if (slot.qualityProfileId) await remember("quality_profiles", slot.qualityProfileId);
        if (slot.lifecycle?.subtitleProfileId)
          await remember("language_profiles", slot.lifecycle.subtitleProfileId);
        if (slot.rootFolderId) {
          const root = await db
            .selectFrom("root_folders")
            .selectAll()
            .where("id", "=", slot.rootFolderId)
            .executeTakeFirst();
          result.set(`root_folders:${slot.rootFolderId}`, {
            table: "root_folders",
            key: slot.rootFolderId,
            digest: root ? digest(root) : null,
          });
        }
      }
    }
    if (cell.table === "delay_profiles" && row.tag_ids !== null)
      for (const id of z
        .array(z.number().int().positive())
        .max(2000)
        .parse(JSON.parse(String(row.tag_ids))))
        await remember("compat_tags", String(id));
    if (cell.table === "app_settings" && cell.key === "delay.activeProfileId")
      await remember("delay_profiles", String(row.value));
    if (
      cell.table === "app_settings" &&
      /^subtitles\.defaultProfile\.(movie|series)$/.test(cell.key)
    )
      await remember("language_profiles", String(row.value));
    if (cell.table === "release_restrictions") {
      if (row.scope_type === "profile") await remember("quality_profiles", String(row.scope_id));
      if (row.scope_type === "tag") await remember("compat_tags", String(row.scope_id));
    }
  }
  const defaultDomains = new Set(
    cells
      .filter(
        (cell) =>
          cell.table === "representation_profiles" &&
          (cell.before?.is_default === 1 || cell.after?.is_default === 1)
      )
      .map((cell) => String(cell.before?.domain ?? cell.after?.domain))
  );
  const touchedRepresentations = cells
    .filter((cell) => cell.table === "representation_profiles")
    .map((cell) => cell.key);
  for (const domain of defaultDomains) {
    const defaults = await db
      .selectFrom("representation_profiles")
      .selectAll()
      .where("domain", "=", domain)
      .where("is_default", "=", 1)
      .where("id", "not in", touchedRepresentations)
      .orderBy("id")
      .limit(MAX_ROWS + 1)
      .execute();
    if (defaults.length > MAX_ROWS)
      conflict("Representation default inventory exceeds restore evidence budget.");
    result.set(`representation-default:${domain}`, {
      table: "representation_profiles",
      key: `default-domain:${domain}`,
      digest: digest(defaults),
    });
  }
  const references = new Set<string>();
  for (const cell of cells.filter((cell) => cell.table === "quality_profiles"))
    for (const id of formatIds(cell.before)) {
      if (
        cells.some(
          (dependency) =>
            dependency.table === "custom_formats" &&
            (dependency.key === id ||
              dependency.before?.name === id ||
              dependency.after?.name === id)
        )
      )
        continue;
      references.add(id);
      if (references.size > MAX_ROWS * 2)
        conflict("Restore dependency evidence exceeds its bounded budget.");
    }
  const formats = references.size
    ? (
        await sql<Row>`select * from custom_formats where id in (${sql.join([...references])}) or name in (${sql.join([...references])}) order by id limit ${MAX_ROWS * 2 + 1}`.execute(
          db
        )
      ).rows
    : [];
  if (formats.length > MAX_ROWS * 2)
    conflict("Restore dependency evidence exceeds its bounded budget.");
  const byReference = new Map<string, Row[]>();
  for (const format of formats)
    for (const reference of new Set([String(format.id), String(format.name)]))
      byReference.set(reference, [...(byReference.get(reference) ?? []), format]);
  for (const id of references) {
    const matches = byReference.get(id);
    if (matches?.length !== 1) {
      // A point must not prevent an explicit repair of dangling legacy scores. The prior
      // state remains evidence, but an unproven dependency can never authorize its restore.
      result.set(`custom_formats:${id}`, { table: "custom_formats", key: id, digest: null });
      continue;
    }
    const format = matches[0]!,
      key = String(format.id);
    if (!touched.has(`custom_formats:${key}`))
      result.set(`custom_formats:${key}`, { table: "custom_formats", key, digest: digest(format) });
  }
  const changedFormats = cells.filter((cell) => cell.table === "custom_formats");
  if (changedFormats.length) {
    // Same established policy budget as ConfigStudio. Overflow refuses capture, never partial proof.
    const profiles = await rows(db, { table: "quality_profiles", all: true }, cipher);
    const changedReferences = new Set(
      changedFormats
        .flatMap((cell) => [cell.key, cell.before?.name, cell.after?.name])
        .filter((value): value is string => typeof value === "string")
    );
    for (const profile of profiles)
      if (
        !touched.has(`quality_profiles:${profile.id}`) &&
        formatIds(profile).some((id) => changedReferences.has(id))
      )
        result.set(`quality_profiles:${profile.id}`, {
          table: "quality_profiles",
          key: String(profile.id),
          digest: digest(profile),
        });
  }
  if (result.size > MAX_ROWS * 2)
    conflict("Restore dependency evidence exceeds its bounded budget.");
  return [...result.values()].sort((a, b) =>
    `${a.table}:${a.key}`.localeCompare(`${b.table}:${b.key}`)
  );
}

/** Caller owns the transaction and authority. Capture failure aborts that transaction. */
export async function beginConfigRestorePoint(
  db: Db,
  options: ConfigRestoreOptions
): Promise<() => Promise<string | null>> {
  if (!db.isTransaction)
    throw new Error("Configuration restore points require the owning transaction");
  await lockNativeConfiguration(
    db,
    options.selection.flatMap((item) =>
      item.table === "app_settings" && item.ids?.includes("delay.activeProfileId")
        ? ["app_settings", "delay_profiles"]
        : [item.table]
    )
  );
  await lockCustomFormats(db);
  const before = new Map<string, { table: RestoreTable; key: string; row: Row | null }>();
  for (const selection of options.selection) {
    if (options.context)
      for (const key of selection.ids ?? [])
        before.set(`${selection.table}:${key}`, { table: selection.table, key, row: null });
    for (const row of await rows(db, selection, options.cipher)) {
      const key = String(row[keyColumn(selection.table)]);
      before.set(`${selection.table}:${key}`, { table: selection.table, key, row });
    }
  }
  if (before.size > MAX_ROWS)
    conflict("Configuration restore point exceeds its bounded batch budget.");
  return async () => {
    const after = new Map<string, { table: RestoreTable; key: string; row: Row }>();
    for (const selection of options.selection)
      for (const row of await rows(db, selection, options.cipher)) {
        const key = String(row[keyColumn(selection.table)]);
        after.set(`${selection.table}:${key}`, { table: selection.table, key, row });
      }
    const cells: Point["cells"] = [];
    for (const id of new Set([...before.keys(), ...after.keys()])) {
      const item = before.get(id) ?? after.get(id)!;
      const old = before.get(id)?.row ?? null,
        next = after.get(id)?.row ?? null;
      if (options.context || canonical(old) !== canonical(next))
        cells.push({ table: item.table, key: item.key, before: old, after: next });
    }
    if (!cells.length && !options.context) return null;
    if (cells.length > MAX_ROWS)
      conflict("Configuration restore point exceeds its bounded batch budget.");
    const sealed = cells.some((cell) => connection(cell.table));
    const point: Point = {
      version: 1,
      operation: options.operation,
      scope: "configuration-only",
      context: options.context === true,
      cells,
      dependencies: await dependencies(db, cells, options.cipher),
      keyFingerprint: sealed ? options.cipher!.fingerprint : null,
    };
    return writePoint(db, point, options.cipher);
  };
}
export async function recordRenameConfigurationContext(db: Db): Promise<void> {
  const finish = await beginConfigRestorePoint(db, {
    operation: "library.rename.configuration-context",
    context: true,
    selection: [{ table: "app_settings", ids: CONFIG_RESTORE_NAMING_KEYS }],
  });
  await finish();
}
/** Migration is scoped by its exact reviewed canonical names/IDs, never by all library rows. */
export async function beginMigrationConfigRestorePoint(
  db: Db,
  items: readonly PlanItem[],
  cipher?: SecretBox
) {
  const selection: ConfigRestoreSelection[] = [];
  const tables: Partial<Record<string, RestoreTable>> = {
    "quality-profile": "quality_profiles",
    "custom-format": "custom_formats",
    "download-client": "download_clients",
    indexer: "indexers",
    "language-profile": "language_profiles",
    tag: "compat_tags",
  };
  for (const item of items) {
    const payload = item.payload as { name?: unknown; label?: unknown; legacyScoreRepair?: { id: string } };
    if (item.kind === "quality-profile" && payload.legacyScoreRepair)
      selection.push({ table: "quality_profiles", ids: [payload.legacyScoreRepair.id] });
    if (item.action === "skip-exists") continue;
    const table = tables[item.kind];
    const payloadName = table === "compat_tags" ? payload.label : payload.name;
    if (table)
      selection.push({ table, names: [typeof payloadName === "string" ? payloadName : item.name] });
    else if (item.kind === "movie" || item.kind === "series")
      selection.push({ table: "representation_profiles", all: true });
    else if (item.kind === "release-restriction")
      selection.push({ table: "release_restrictions", all: true });
    else if (item.kind === "tag-rule")
      selection.push({ table: "app_settings", ids: [TAG_PROFILE_RULES_SETTING] });
    else if (item.kind === "subtitle-default") {
      const domain = (item.payload as { domain?: unknown }).domain;
      if (domain !== "movie" && domain !== "series")
        conflict("Unsupported subtitle default capture.");
      selection.push({ table: "app_settings", ids: [`subtitles.defaultProfile.${domain}`] });
    } else if (item.kind === "naming")
      selection.push({
        table: "app_settings",
        ids: Object.keys((item.payload as { settings: Record<string, string> }).settings),
      });
    else if (item.kind === "delay-profile") {
      const payload = item.payload as { expectedDelayProfile?: { id: string }; scoped?: unknown; name?: unknown };
      if (payload.expectedDelayProfile) selection.push({ table: "delay_profiles", ids: [payload.expectedDelayProfile.id] });
      // A scoped donor profile is a new row, captured by name.
      if (payload.scoped === true && typeof payload.name === "string")
        selection.push({ table: "delay_profiles", names: [payload.name] });
    }
  }
  const grouped = new Map<RestoreTable, ConfigRestoreSelection>();
  for (const item of selection) {
    const group = grouped.get(item.table) ?? { table: item.table, ids: [], names: [] };
    group.ids = [...new Set([...(group.ids ?? []), ...(item.ids ?? [])])];
    group.names = [...new Set([...(group.names ?? []), ...(item.names ?? [])])];
    if (item.all) group.all = true;
    grouped.set(item.table, group);
  }
  return beginConfigRestorePoint(db, {
    operation: "migration.apply",
    selection: [...grouped.values()],
    ...(cipher ? { cipher } : {}),
  });
}
async function writePoint(db: Db, point: Point, cipher?: SecretBox): Promise<string> {
  const raw = canonical(point);
  if (Buffer.byteLength(raw) > MAX_BYTES)
    conflict("Configuration restore point exceeds the 4 MiB evidence budget.");
  const content = point.keyFingerprint ? cipher!.encrypt(raw) : raw;
  const latest = await db
    .selectFrom("config_docs")
    .select((eb) => eb.fn.max("version").as("version"))
    .where("kind", "in", KINDS)
    .executeTakeFirst();
  const id = randomUUID(),
    at = nowIso();
  await db
    .insertInto("config_docs")
    .values({
      id,
      kind: point.keyFingerprint ? SEALED_CONFIG_RESTORE_KIND : CONFIG_RESTORE_KIND,
      version: Number(latest?.version ?? 0) + 1,
      content,
      source: "automatic",
      source_detail: null,
      comment: point.operation,
      applied_at: null,
      created_at: at,
    })
    .execute();
  // 32 * 4 MiB maximum private evidence; never retain unbounded connection history.
  const retained = await db
    .selectFrom("config_docs")
    .select(["id", "created_at"])
    .where("kind", "in", KINDS)
    .orderBy("version", "desc")
    .execute();
  const cutoff = new Date(Date.now() - 90 * 86400_000).toISOString();
  const expired = retained
    .filter((row, i) => i >= MAX_POINTS || row.created_at < cutoff)
    .map((row) => row.id);
  if (expired.length) await db.deleteFrom("config_docs").where("id", "in", expired).execute();
  return id;
}
async function load(
  db: Db,
  id: string,
  cipher?: SecretBox
): Promise<{ point: Point; revision: string }> {
  const doc = await db
    .selectFrom("config_docs")
    .select(["kind", "content"])
    .where("kind", "in", KINDS)
    .where("id", "=", id)
    .executeTakeFirst();
  if (!doc) throw new AppError(ErrorCode.NOT_FOUND, "Configuration restore point not found.", 404);
  if (Buffer.byteLength(doc.content) > MAX_BYTES * 2)
    conflict("Restore evidence exceeds its budget.");
  try {
    if (doc.kind === SEALED_CONFIG_RESTORE_KIND && (!cipher || !cipher.isEncrypted(doc.content)))
      conflict("The configuration restore point key is unavailable.");
    const point = pointSchema.parse(
      JSON.parse(
        doc.kind === SEALED_CONFIG_RESTORE_KIND ? cipher!.decrypt(doc.content) : doc.content
      )
    );
    if ((point.keyFingerprint !== null) !== (doc.kind === SEALED_CONFIG_RESTORE_KIND))
      conflict("Invalid restore point key binding.");
    if (
      point.cells.some((cell) => connection(cell.table)) !== (point.keyFingerprint !== null) ||
      (point.keyFingerprint !== null && !/^[a-f0-9]{32}$/.test(point.keyFingerprint))
    )
      conflict("Invalid connection restore key binding.");
    if (new Set(point.cells.map((cell) => `${cell.table}:${cell.key}`)).size !== point.cells.length)
      conflict("Duplicate restore cell evidence.");
    for (const cell of point.cells) {
      validateRow(cell.table, cell.key, cell.before);
      validateRow(cell.table, cell.key, cell.after);
    }
    return { point, revision: digest(point) };
  } catch {
    return conflict(
      "Configuration restore evidence is unavailable or cannot be decrypted with this deployment key."
    );
  }
}

async function eligibility(
  db: Db,
  point: Point,
  cipher?: SecretBox,
  lockReferences = false
): Promise<string | null> {
  if (point.context) return "configuration-context-only";
  for (const cell of point.cells) {
    const current = await readCell(db, cell.table, cell.key, cipher);
    if (canonical(current) !== canonical(cell.after)) return "configuration-changed";
  }
  const reviewedRepresentations = point.cells
    .filter((cell) => cell.table === "representation_profiles")
    .map((cell) => cell.key);
  for (const domain of new Set(
    point.cells
      .filter((cell) => cell.table === "representation_profiles" && cell.before?.is_default === 1)
      .map((cell) => String(cell.before!.domain))
  )) {
    const unreviewed = await db
      .selectFrom("representation_profiles")
      .select("id")
      .where("domain", "=", domain)
      .where("is_default", "=", 1)
      .where("id", "not in", reviewedRepresentations)
      .executeTakeFirst();
    if (unreviewed) return "dependency-changed";
  }
  const references = await proveCreatedConfigurationRemovals(db, point.cells, {
    lock: lockReferences,
    ...(cipher ? { cipher } : {}),
  });
  if (references.state === "referenced") return "dependency-changed";
  if (references.state === "unknown") return "created-row-reference-proof-unavailable";
  if (
    point.dependencies.some((dependency) => dependency.digest === null) ||
    digest(await dependencies(db, point.cells, cipher)) !== digest(point.dependencies)
  )
    return "dependency-changed";
  return null;
}
export async function listConfigRestorePoints(db: Db) {
  const points = await db
    .selectFrom("config_docs")
    .select(["id", "version", "comment", "created_at", "kind"])
    .where("kind", "in", KINDS)
    .orderBy("version", "desc")
    .limit(MAX_POINTS)
    .execute();
  return {
    points: points.map((point) => ({
      id: point.id,
      version: point.version,
      operation: point.comment,
      createdAt: point.created_at,
      includesConnections: point.kind === SEALED_CONFIG_RESTORE_KIND,
    })),
    scope: "configuration-only" as const,
    exclusions: [
      "library",
      "jobs",
      "journals",
      "authentication",
      "filesystem-effects",
      "environment-configuration",
    ],
  };
}
export async function previewConfigRestorePoint(
  db: Db,
  id: string,
  cipher?: SecretBox,
  actorKey = ""
) {
  const { point } = await load(db, id, cipher),
    view = await restoreView(db, point, cipher),
    reason = view.reason;
  const revision = digest({ point, cells: view.cells, actorKey });
  return {
    id,
    revision,
    operation: point.operation,
    scope: point.scope,
    restorable: reason === null,
    reason,
    includesConnections: point.keyFingerprint !== null,
    ...reviewDiff(view.cells, point.context),
  };
}
type ReviewValue =
  | { state: "missing" }
  | { state: "redacted"; present: boolean }
  | { state: "value"; value: string | number | null; truncated: boolean };
function reviewValue(
  table: RestoreTable,
  field: string,
  value: Row[string] | undefined
): ReviewValue {
  if (value === undefined) return { state: "missing" };
  if (
    connection(table) &&
    ["password", "api_key", "username", "proxy", "settings", "url_base"].includes(field)
  )
    return { state: "redacted", present: value !== null && value !== "" };
  if (connection(table) && field === "host" && value !== null) {
    if (typeof value !== "string") return { state: "redacted", present: true };
    const ip = value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
    const hostname =
      value.length <= 253 &&
      value.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
    if (isIP(ip) || hostname) return { state: "value", value, truncated: false };
    if (!/^https?:\/\//i.test(value)) return { state: "redacted", present: value !== "" };
  }
  if (connection(table) && ["url", "host"].includes(field) && typeof value === "string") {
    try {
      const parsed = new URL(value),
        origin = parsed.origin;
      if (!/^https?:$/.test(parsed.protocol) || origin === "null")
        return { state: "redacted", present: value !== "" };
      return { state: "value", value: origin, truncated: origin !== value };
    } catch {
      return { state: "redacted", present: value !== "" };
    }
  }
  return {
    state: "value",
    value: typeof value === "string" ? value.slice(0, 512) : value,
    truncated: typeof value === "string" && value.length > 512,
  };
}
function reviewDiff(cells: Point["cells"], context: boolean) {
  const budget = {
    maxChanges: 100,
    maxFieldsPerChange: 32,
    maxValueCharacters: 512,
    maxBytes: 65536,
  };
  let totalChanges = 0,
    totalFields = 0,
    shownFields = 0,
    bytes = 0,
    truncated = false;
  const changes = [];
  for (const cell of cells) {
    const fields = [
      ...new Set([...Object.keys(cell.before ?? {}), ...Object.keys(cell.after ?? {})]),
    ].filter(
      (field) =>
        field !== "__revision" && canonical(cell.before?.[field]) !== canonical(cell.after?.[field])
    );
    if (!fields.length) continue;
    totalChanges++;
    totalFields += fields.length;
    if (changes.length >= budget.maxChanges) {
      truncated = true;
      continue;
    }
    const entry = {
      table: cell.table,
      key: connection(cell.table) ? null : cell.key,
      action:
        cell.before === null
          ? "remove-created"
          : cell.after === null
            ? "recreate"
            : context
              ? "context"
              : "restore-fields",
      fields: fields.slice(0, budget.maxFieldsPerChange),
      values: fields.slice(0, budget.maxFieldsPerChange).map((field) => ({
        field,
        current: reviewValue(cell.table, field, cell.after?.[field]),
        target: reviewValue(cell.table, field, cell.before?.[field]),
      })),
    };
    const size = Buffer.byteLength(JSON.stringify(entry));
    if (bytes + size > budget.maxBytes) {
      truncated = true;
      continue;
    }
    bytes += size;
    shownFields += entry.values.length;
    changes.push(entry);
    if (
      fields.length > entry.fields.length ||
      entry.values.some(
        (value) =>
          (value.current.state === "value" && value.current.truncated) ||
          (value.target.state === "value" && value.target.truncated)
      )
    )
      truncated = true;
  }
  return {
    changes,
    review: {
      totalChanges,
      shownChanges: changes.length,
      totalFields,
      shownFields,
      truncated,
      budget,
    },
  };
}
async function restoreView(db: Db, point: Point, cipher?: SecretBox, lockReferences = false) {
  if (!point.context)
    return { cells: point.cells, reason: await eligibility(db, point, cipher, lockReferences) };
  const cells = [];
  for (const cell of point.cells)
    cells.push({ ...cell, after: await readCell(db, cell.table, cell.key, cipher) });
  const changed = cells.filter((cell) => canonical(cell.before) !== canonical(cell.after));
  if (!changed.length) return { cells, reason: "configuration-context-only" };
  return {
    cells: changed,
    reason: await eligibility(db, { ...point, context: false, cells }, cipher, lockReferences),
  };
}
async function validateTarget(db: Db, cell: Point["cells"][number]): Promise<void> {
  const row = cell.before;
  if (!row) return;
  if (cell.table === "quality_profiles") {
    const allowed: unknown = JSON.parse(String(row.items));
    if (
      !Array.isArray(allowed) ||
      !allowed.length ||
      new Set(allowed).size !== allowed.length ||
      allowed.some((quality) => !(QUALITIES as readonly unknown[]).includes(quality)) ||
      !allowed.includes(row.cutoff)
    )
      conflict("The recorded quality policy is no longer valid.");
    validateQualityGroups(
      row.quality_groups === null ? null : JSON.parse(String(row.quality_groups))
    );
    await validateCanonicalProfileScores(db, JSON.parse(String(row.format_scores)));
    if (readAudioProfilePolicy(row.audio_policy === null ? null : String(row.audio_policy)).invalid)
      conflict("The recorded audio policy is no longer valid.");
    if (row.comic_policy != null) {
      try {
        comicArchivePolicySchema.parse(JSON.parse(String(row.comic_policy)));
      } catch {
        conflict("The recorded Comics archive policy is no longer valid.");
      }
    }
    if (
      row.comic_policy == null &&
      (await db
        .selectFrom("comic_series")
        .select("identity_id")
        .where("quality_profile_id", "=", cell.key)
        .limit(1)
        .executeTakeFirst())
    )
      conflict("Current Comics series require this archive policy.");
    const duplicate =
      await sql`select id from quality_profiles where lower(name) = lower(${row.name}) and id <> ${cell.key} limit 1`.execute(
        db
      );
    if (duplicate.rows.length)
      conflict("The recorded profile name is now used by another profile.");
  } else if (cell.table === "custom_formats") {
    validateDesiredFormats([
      {
        name: String(row.name),
        spec: JSON.parse(String(row.spec)),
        mediaDomains: row.media_domains === null ? null : JSON.parse(String(row.media_domains)),
        trashId: row.trash_id === null ? null : String(row.trash_id),
      },
    ]);
    const duplicate =
      await sql`select id from custom_formats where name = ${row.name} and id <> ${cell.key} limit 1`.execute(
        db
      );
    if (duplicate.rows.length) conflict("The recorded format name is now used by another format.");
  } else if (
    cell.table === "app_settings" &&
    (cell.key === NAMING_COLON_KEYS.movie || cell.key === NAMING_COLON_KEYS.episode)
  ) {
    if (!parseColonPolicy(row.value)) conflict("The recorded colon replacement is no longer valid.");
  } else if (cell.table === "app_settings" && cell.key === NAMING_MULTI_EPISODE_KEY) {
    if (!parseMultiEpisodeStyle(row.value)) conflict("The recorded multi-episode style is no longer valid.");
  } else if (cell.table === "app_settings" && cell.key.startsWith("naming.")) {
    const domain = /^naming\.(artistFolder|albumFolder|trackFile|multiDiscTrackFile)$/.test(cell.key)
      ? "music"
      : /^naming\.(authorFolder|bookFile)$/.test(cell.key)
        ? "book"
        : cell.key.startsWith("naming.movie")
          ? "movie"
          : "episode";
    if (
      typeof row.value !== "string" ||
      !row.value.trim() ||
      row.value.length > 1000 ||
      /[\u0000-\u001f\u007f-\u009f]/.test(row.value) ||
      !NamingEngine.validate(row.value, domain).valid
    )
      conflict("The recorded naming template is no longer valid.");
  } else if (cell.table === "delay_profiles") {
    delayProfileFields.parse({
      name: row.name,
      preferredProtocol: row.preferred_protocol,
      torrentDelayMinutes: row.torrent_delay_minutes,
      usenetDelayMinutes: row.usenet_delay_minutes,
      bypassAboveFormatScore: row.bypass_above_format_score,
      ...(row.bypass_if_highest_quality === undefined ? {} : { bypassIfHighestQuality: row.bypass_if_highest_quality === 1 }),
      mediaDomains: row.media_domains === null ? null : JSON.parse(String(row.media_domains)),
      tagIds: row.tag_ids === null ? null : JSON.parse(String(row.tag_ids)),
    });
    if (row.tag_ids !== null) {
      const tags = z
        .array(z.number().int().positive())
        .max(2000)
        .parse(JSON.parse(String(row.tag_ids)));
      const found = tags.length
        ? await db.selectFrom("compat_tags").select("id").where("id", "in", tags).execute()
        : [];
      if (new Set(tags).size !== found.length) conflict("Recorded delay tags no longer exist.");
    }
  } else if (cell.table === "language_profiles") {
    subtitleProfileFields.parse({
      name: row.name,
      requirements: JSON.parse(String(row.requirements)),
      audioExclusions: JSON.parse(String(row.audio_exclusions)),
      equivalences: JSON.parse(String(row.equivalences)),
    });
  } else if (cell.table === "compat_tags") {
    z.number().int().positive().parse(row.id);
    validateTagLabel(row.label);
    const duplicate = await db
      .selectFrom("compat_tags")
      .select("id")
      .where("label", "=", String(row.label))
      .where("id", "!=", Number(cell.key))
      .executeTakeFirst();
    if (duplicate) conflict("The recorded tag label is now used by another tag.");
  } else if (cell.table === "release_restrictions") {
    const spec = validateReleaseRestrictionSpec({
      name: row.name,
      enabled: row.enabled === 1,
      mode: row.mode,
      scope: { type: row.scope_type, id: row.scope_id },
      alternatives: JSON.parse(String(row.alternatives)),
      preferenceScore: row.preference_score,
    });
    if (!(await new ReleaseRestrictionRepository(db).scopeBindingExists(spec.scope)))
      conflict("Recorded restriction scope no longer exists.");
    if (cell.after === null) {
      const count = await db
        .selectFrom("release_restrictions")
        .select(({ fn }) => fn.countAll<number>().as("count"))
        .executeTakeFirstOrThrow();
      if (Number(count.count) >= 256)
        conflict("Restriction capacity no longer permits this restore.");
    }
  } else if (cell.table === "app_settings" && cell.key === TAG_PROFILE_RULES_SETTING) {
    let stored: unknown;
    try {
      stored = JSON.parse(String(row.value));
    } catch {
      stored = null;
    }
    if (!Array.isArray(stored) || parseTagProfileRules(String(row.value)).length !== stored.length)
      conflict("The recorded tag rules are no longer valid.");
  } else if (cell.table === "app_settings" && cell.key === "delay.activeProfileId") {
    const active = await db
      .selectFrom("delay_profiles")
      .selectAll()
      .where("id", "=", String(row.value))
      .executeTakeFirst();
    if (
      !active ||
      (active.media_domains !== null && JSON.parse(active.media_domains).length) ||
      (active.tag_ids !== null && JSON.parse(active.tag_ids).length)
    )
      conflict("Recorded active delay profile is missing or scoped.");
  } else if (
    cell.table === "app_settings" &&
    /^subtitles\.defaultProfile\.(movie|series)$/.test(cell.key)
  ) {
    if (
      !(await db
        .selectFrom("language_profiles")
        .select("id")
        .where("id", "=", String(row.value))
        .executeTakeFirst())
    )
      conflict("Recorded subtitle default no longer exists.");
  }
}
export async function restoreConfigPoint(
  db: Db,
  id: string,
  revision: string,
  authorize: (trx: Db) => Promise<void>,
  cipher?: SecretBox,
  actorKey = "",
  context: { authorizeAudio?: (trx: Db) => Promise<void>; actorUserId?: string } = {}
) {
  return db.transaction().execute(async (trx) => {
    await authorize(trx);
    const { point } = await load(trx, id, cipher);
    const needsAudio = point.cells.some(
      (cell) =>
        (cell.table === "quality_profiles" &&
          (cell.before?.audio_policy != null || cell.after?.audio_policy != null)) ||
        (cell.table === "representation_profiles" &&
          (cell.before?.domain === "music" || cell.after?.domain === "music"))
    );
    if (needsAudio) {
      if (!context.authorizeAudio) conflict("Current audio configuration authority is required.");
      await context.authorizeAudio(trx);
    }
    if (
      point.cells.some(
        (cell) =>
          cell.table === "app_settings" && /^naming\.(authorFolder|bookFile)$/.test(cell.key)
      )
    )
      await lockBookIsbnWrite(trx);
    if (
      point.cells.some(
        (cell) =>
          cell.table === "app_settings" &&
          /^naming\.(artistFolder|albumFolder|trackFile|multiDiscTrackFile)$/.test(cell.key)
      )
    )
      await withRepresentationWrite(trx, async () => {});
    await lockNativeConfiguration(
      trx,
      point.cells.flatMap((cell) =>
        cell.table === "app_settings" && cell.key === "delay.activeProfileId"
          ? ["app_settings", "delay_profiles"]
          : [cell.table]
      )
    );
    await lockCustomFormats(trx);
    const view = await restoreView(trx, point, cipher, true),
      currentRevision = digest({ point, cells: view.cells, actorKey });
    if (revision !== currentRevision)
      conflict("Configuration restore review changed; preview again.");
    const reason = view.reason;
    if (reason) conflict(`Configuration restore refused: ${reason}.`);
    const finish = await beginConfigRestorePoint(trx, {
      operation: "configuration.restore",
      selection: view.cells.map((cell) => ({ table: cell.table, ids: [cell.key] })),
      ...(cipher ? { cipher } : {}),
    });
    // Restore existing dependencies before their consumers; remove newly created consumers before
    // newly created dependencies. The entire prospective point remains one atomic metadata unit.
    const order = (cell: Point["cells"][number]) => {
      const rank = {
        custom_formats: 0,
        compat_tags: 0,
        indexers: 0,
        download_clients: 0,
        language_profiles: 1,
        quality_profiles: 2,
        delay_profiles: 3,
        release_restrictions: 4,
        app_settings: 5,
        representation_profiles: 6,
      }[cell.table];
      return cell.before === null ? 100 - rank : rank;
    };
    for (const cell of [...view.cells].sort((a, b) => order(a) - order(b))) {
      await validateTarget(trx, cell);
      if (cell.table === "representation_profiles") {
        const repo = new RepresentationProfileRepository(trx);
        if (cell.before === null) await repo.remove(cell.key);
        else
          await repo.restoreConfiguration(
            z
              .object({
                id: z.string().uuid(),
                name: z.string(),
                domain: z.string(),
                slots: z.string(),
                is_default: z.number().int().min(0).max(1),
                created_at: z.string(),
                updated_at: z.string(),
              })
              .parse(cell.before)
          );
        continue;
      }
      if (cell.table === "language_profiles") {
        const key = `subtitles.profile.revision:${cell.key}`,
          value = randomUUID();
        await trx
          .insertInto("app_settings")
          .values({ key, value, updated_at: nowIso() })
          .onConflict((oc) => oc.column("key").doUpdateSet({ value, updated_at: nowIso() }))
          .execute();
      }
      if (cell.before === null)
        await sql`delete from ${sql.table(cell.table)} where ${sql.ref(keyColumn(cell.table))} = ${cell.key}`.execute(
          trx
        );
      else {
        const row = sealedRow(cell.table, { ...cell.before }, cipher);
        delete row.__revision;
        if (cell.table === "release_restrictions")
          row.version = Math.max(Number(cell.before.version), Number(cell.after?.version ?? 0)) + 1;
        if ("updated_at" in row)
          row.updated_at = new Date(
            Math.max(Date.now(), Date.parse(String(cell.after?.updated_at ?? "")) + 1 || 0)
          ).toISOString();
        const columns = Object.keys(row);
        if (cell.after === null)
          await sql`insert into ${sql.table(cell.table)} (${sql.join(columns.map((column) => sql.ref(column)))}) values (${sql.join(columns.map((column) => row[column]))})`.execute(
            trx
          );
        else
          await sql`update ${sql.table(cell.table)} set ${sql.join(columns.filter((column) => column !== keyColumn(cell.table) && column !== "created_at").map((column) => sql`${sql.ref(column)} = ${row[column]}`))} where ${sql.ref(keyColumn(cell.table))} = ${cell.key}`.execute(
            trx
          );
      }
    }
    if (point.cells.some((cell) => cell.table === "custom_formats"))
      await recordCustomFormatRevision(trx, {
        source: "rollback",
        comment: `Configuration restore ${id}`,
      });
    if (
      point.cells.some(
        (cell) =>
          cell.table === "delay_profiles" ||
          (cell.table === "app_settings" &&
            (cell.key === "delay.activeProfileId" || cell.key === TAG_PROFILE_RULES_SETTING))
      )
    )
      await trx
        .insertInto("app_settings")
        .values({ key: "delay.profiles.revision", value: randomUUID(), updated_at: nowIso() })
        .onConflict((oc) =>
          oc.column("key").doUpdateSet({ value: randomUUID(), updated_at: nowIso() })
        )
        .execute();
    const undoPointId = await finish();
    await trx
      .insertInto("events")
      .values({
        id: randomUUID(),
        type: "configuration.restored",
        occurred_at: nowIso(),
        correlation_id: null,
        resource_ref: "configuration:restore-points",
        job_id: null,
        payload: JSON.stringify({
          restorePointId: id,
          undoPointId,
          actorUserId: context.actorUserId ?? null,
          scope: "configuration-only",
        }),
      })
      .execute();
    if (needsAudio) await context.authorizeAudio!(trx);
    await authorize(trx);
    return { ok: true as const, undoPointId, scope: "configuration-only" as const };
  });
}
