import { applicationMessage } from "@mediarr/contracts/api-messages";
import type { FastifyRequest } from "fastify";
import { AppError, ErrorCode, type SessionUser } from "@mediarr/contracts";
import { nowIso, sql, type Db } from "@mediarr/database";
import { cachedSetting, invalidateCachedSetting } from "./settingCache.js";

/** A boolean SQL fragment usable in `.where(...)`. */
type Predicate = ReturnType<typeof sql<boolean>>;

/**
 * Privacy boundary of the optional adult domain (master TODO 258/259, DECISION_LOG 2026-10-28,
 * see docs/deployment/DOCKER.md). The domain is visible only to a user holding the explicit
 * `adult` permission (an admin role never implies it) AND only while the owner has enabled it.
 * Outside that scope every adult surface answers 404 (never 403, which would confirm it exists)
 * and shared lists omit adult rows. Every adult resource ref and identity kind starts with
 * `adult-`, and adult job types start with `adult.`, so one prefix test classifies them.
 */
export const ADULT_ENABLED_KEY = "adult.enabled";
export const ADULT_REF_PREFIX = "adult-";
export const ADULT_JOB_PREFIX = "adult.";

export function hasAdultPermission(user: SessionUser | null | undefined): boolean {
  return user?.permissions?.includes("adult") === true;
}

export async function adultEnabled(db: Db): Promise<boolean> {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", ADULT_ENABLED_KEY)
    .executeTakeFirst();
  return row?.value === "1";
}

export async function setAdultEnabled(db: Db, enabled: boolean): Promise<void> {
  const value = enabled ? "1" : "0";
  await db
    .insertInto("app_settings")
    .values({ key: ADULT_ENABLED_KEY, value, updated_at: nowIso() })
    .onConflict((conflict) => conflict.column("key").doUpdateSet({ value, updated_at: nowIso() }))
    .execute();
  // Inside a transaction the caller invalidates AFTER commit (`invalidateAdultEnabledCache`), so a
  // concurrent request cannot re-cache the old value between invalidation and commit.
  if (!db.isTransaction) invalidateCachedSetting(ADULT_ENABLED_KEY);
}

/** Call after the transaction that ran `setAdultEnabled` has committed. */
export function invalidateAdultEnabledCache(): void {
  invalidateCachedSetting(ADULT_ENABLED_KEY);
}

/**
 * D15: the request-path read (route hooks, list scoping) — cached up to 3 s per process.
 * In-process writes invalidate it after commit; another process (or a direct DB write) is seen
 * within the 3 s TTL. Job-side checks and `freshPrivacyScope` keep the uncached `adultEnabled`.
 */
async function adultEnabledCached(db: Db): Promise<boolean> {
  return (await cachedSetting(db, ADULT_ENABLED_KEY)) === "1";
}

/** What the requesting user may see: the domain only with the permission and while enabled. */
export async function privacyScope(
  req: Pick<FastifyRequest, "sessionUser">,
  db: Db
): Promise<{ adult: boolean }> {
  if (!hasAdultPermission(req.sessionUser)) return { adult: false };
  return { adult: await adultEnabledCached(db) };
}

/**
 * The scope re-read from the database (permission and setting) rather than from the session
 * captured at connect: long-lived streams use it so a revoke narrows them without a reconnect.
 */
export async function freshPrivacyScope(
  req: Pick<FastifyRequest, "sessionUser">,
  db: Db
): Promise<{ adult: boolean }> {
  const user = req.sessionUser;
  if (!user) return { adult: false };
  const granted = await db
    .selectFrom("user_permissions")
    .select("permission")
    .where("user_id", "=", user.id)
    .where("permission", "=", "adult")
    .executeTakeFirst();
  return granted ? { adult: await adultEnabled(db) } : { adult: false };
}

/** 404 unless the caller may see the adult domain (the settings surface may skip `enabled`). */
export async function requireAdult(
  req: Pick<FastifyRequest, "sessionUser">,
  db: Db,
  options: { allowDisabled?: boolean } = {}
): Promise<SessionUser> {
  const user = req.sessionUser;
  if (!user) throw new AppError(ErrorCode.UNAUTHENTICATED, applicationMessage("apiMessage.authentication_required_0fcfb12dfa"), 401);
  const visible =
    hasAdultPermission(user) && (options.allowDisabled === true || (await adultEnabledCached(db)));
  if (!visible) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_e3ebaa16dd"), 404);
  return user;
}

export const isAdultRef = (ref: string | null | undefined): boolean =>
  typeof ref === "string" && ref.startsWith(ADULT_REF_PREFIX);
export const isAdultJobType = (type: string | null | undefined): boolean =>
  typeof type === "string" && type.startsWith(ADULT_JOB_PREFIX);

/** A Kysely predicate keeping rows whose ref column is null or not an adult ref. */
export function hideAdultRef(column: string): Predicate {
  return sql<boolean>`(${sql.ref(column)} is null or substr(${sql.ref(column)}, 1, ${ADULT_REF_PREFIX.length}) <> ${ADULT_REF_PREFIX})`;
}

/** A Kysely predicate keeping rows whose correlation is not registered as private. */
export function hidePrivateCorrelation(column: string): Predicate {
  // An unqualified column would bind to the subquery's own table and hide every correlated row.
  if (!/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/i.test(column))
    throw new Error("hidePrivateCorrelation needs a table-qualified column, e.g. jobs.correlation_id");
  return sql<boolean>`(${sql.ref(column)} is null or not exists (select 1 from privacy_correlations pc where pc.correlation_id = ${sql.ref(column)}))`;
}

/** Register a correlation as private (idempotent), so its jobs/events/grabs stay hidden. */
export async function registerPrivateCorrelation(
  db: Db,
  correlationId: string,
  scope: "adult" = "adult"
): Promise<void> {
  await db
    .insertInto("privacy_correlations")
    .values({ correlation_id: correlationId, scope, created_at: nowIso() })
    .onConflict((conflict) => conflict.column("correlation_id").doNothing())
    .execute();
}

/** The adult library root (`MEDIARR_ADULT_ROOT`); never listed outside the privacy scope. */
export const ADULT_ROOT_ID = "library:adult";

/**
 * The private Library Integrity report for the adult root (TODO 259). The public
 * `integrity.lastReport` never contains the adult root; this setting is read only inside the scope.
 */
export const ADULT_INTEGRITY_REPORT_KEY = "integrity.adultReport";

/**
 * Free-text records (recycle reasons, tombstones, undo items) name adult items by text only: they
 * count as adult when they mention an adult ref kind or a path under the adult library root.
 */
export function mentionsAdultText(value: unknown, adultRootPath: string | null): boolean {
  const text = JSON.stringify(value) ?? "";
  if (/adult-(scene|movie|studio|performer)\b/.test(text)) return true;
  if (!adultRootPath) return false;
  const forward = adultRootPath.replace(/\\/g, "/");
  return text.includes(JSON.stringify(adultRootPath).slice(1, -1)) || text.includes(forward);
}
export const isAdultRootId = (rootId: string | null | undefined): boolean => rootId === ADULT_ROOT_ID;

/** A Kysely predicate keeping incidents that carry no privacy scope. */
export function hidePrivateIncident(column: string): Predicate {
  return sql<boolean>`(${sql.ref(column)} is null)`;
}

/** A Kysely predicate keeping rows whose file asset is not bound to an adult item. */
export function hideAdultFile(column: string): Predicate {
  if (!/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/i.test(column))
    throw new Error("hideAdultFile needs a table-qualified column, e.g. file_assets.id");
  return sql<boolean>`(${sql.ref(column)} is null or not exists (select 1 from adult_scenes adult_file where adult_file.file_asset_id = ${sql.ref(column)}))`;
}

/** File asset ids bound to adult items (`adult_scenes.file_asset_id`). */
export async function adultFileAssetIds(db: Db): Promise<Set<string>> {
  const rows = await db
    .selectFrom("adult_scenes")
    .select("file_asset_id")
    .where("file_asset_id", "is not", null)
    .execute();
  return new Set(rows.map((r) => r.file_asset_id!).filter(Boolean));
}

export async function isAdultFile(db: Db, fileAssetId: string | null | undefined): Promise<boolean> {
  if (!fileAssetId) return false;
  const row = await db
    .selectFrom("adult_scenes")
    .select("identity_id")
    .where("file_asset_id", "=", fileAssetId)
    .executeTakeFirst();
  return row !== undefined;
}

/** True when the identity is an adult identity (`media_identities.kind` starts with `adult-`). */
export async function isAdultIdentity(db: Db, identityId: string | null | undefined): Promise<boolean> {
  if (!identityId) return false;
  const row = await db
    .selectFrom("media_identities")
    .select("kind")
    .where("id", "=", identityId)
    .executeTakeFirst();
  return isAdultRef(row?.kind);
}

export async function isPrivateCorrelation(db: Db, correlationId: string | null | undefined): Promise<boolean> {
  if (!correlationId) return false;
  const row = await db
    .selectFrom("privacy_correlations")
    .select("correlation_id")
    .where("correlation_id", "=", correlationId)
    .executeTakeFirst();
  return row !== undefined;
}

/** The not-found error every hidden adult surface answers with (never 403). */
export const adultNotFound = (): AppError => new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_e3ebaa16dd"), 404);

/** 404 when the file is bound to an adult item and the caller is outside the privacy scope. */
export async function assertFileVisible(
  req: Pick<FastifyRequest, "sessionUser">,
  db: Db,
  fileAssetId: string
): Promise<void> {
  if (!(await isAdultFile(db, fileAssetId))) return;
  if (!(await privacyScope(req, db)).adult) throw adultNotFound();
}

/** 404 for an adult resource ref outside the privacy scope (or always, with `always`). */
export async function assertRefVisible(
  req: Pick<FastifyRequest, "sessionUser">,
  db: Db,
  ref: string | null | undefined,
  options: { always?: boolean } = {}
): Promise<void> {
  if (!isAdultRef(ref)) return;
  if (options.always === true || !(await privacyScope(req, db)).adult) throw adultNotFound();
}

/**
 * True when a projected row (finding, candidate, plan, owner) names the adult domain: a `domain`
 * of `adult`, the adult library root, any `adult-` ref, or a file asset bound to an adult item.
 * A bounded walk, so a generic list can be filtered without knowing each row's exact shape.
 */
export function mentionsAdult(value: unknown, adultFiles: ReadonlySet<string>): boolean {
  // Fail closed: a row too large or too deep to inspect fully is treated as adult (hidden).
  let budget = 50_000;
  const walk = (node: unknown, key: string | null, depth: number): boolean => {
    if (node === null || node === undefined) return false;
    if (budget-- <= 0 || depth > 16) return true;
    if (typeof node === "string") {
      if (node.startsWith(ADULT_REF_PREFIX) || node === ADULT_ROOT_ID) return true;
      if (key === "domain" && node === "adult") return true;
      return adultFiles.has(node);
    }
    if (Array.isArray(node)) return node.some((item) => walk(item, key, depth + 1));
    if (typeof node === "object")
      return Object.entries(node as Record<string, unknown>).some(([k, v]) => walk(v, k, depth + 1));
    return false;
  };
  return walk(value, null, 0);
}

/** Drop adult rows from a shared list unless the caller is inside the adult privacy scope. */
export async function scopeList<T>(
  req: Pick<FastifyRequest, "sessionUser">,
  db: Db,
  rows: readonly T[]
): Promise<T[]> {
  if ((await privacyScope(req, db)).adult) return [...rows];
  const evidence = await adultEvidenceIds(db);
  return rows.filter((row) => !mentionsAdult(row, evidence));
}

/** Grabs for an adult ref or a private correlation: ids, correlations and client job ids. */
export async function adultGrabs(
  db: Db
): Promise<{ ids: Set<string>; correlations: Set<string>; externalIds: Set<string> }> {
  const rows = await db
    .selectFrom("grabs")
    .select(["id", "correlation_id", "external_client_job_id"])
    .where((eb) =>
      eb.or([
        eb("resource_ref", "like", `${ADULT_REF_PREFIX}%`),
        eb.exists(
          eb
            .selectFrom("privacy_correlations")
            .select("correlation_id")
            .whereRef("privacy_correlations.correlation_id", "=", "grabs.correlation_id")
        ),
      ])
    )
    .execute();
  return {
    ids: new Set(rows.map((r) => r.id)),
    correlations: new Set(rows.map((r) => r.correlation_id)),
    externalIds: new Set(rows.flatMap((r) => (r.external_client_job_id ? [r.external_client_job_id] : []))),
  };
}

/** Opaque ids that mark a row as adult: adult-bound file assets plus adult grab ids/correlations. */
export async function adultEvidenceIds(db: Db): Promise<Set<string>> {
  const [files, grabs] = await Promise.all([adultFileAssetIds(db), adultGrabs(db)]);
  return new Set([...files, ...grabs.ids, ...grabs.correlations]);
}

/** Download-client category prefix of adult grabs (`mediarr-adult`, `mediarr-adult-movie`, ...). */
export const ADULT_CLIENT_CATEGORY_PREFIX = "mediarr-adult";
export const isAdultClientCategory = (category: string | null | undefined): boolean =>
  typeof category === "string" && category.toLowerCase().startsWith(ADULT_CLIENT_CATEGORY_PREFIX);

/**
 * A Kysely predicate keeping download-client jobs that are not adult: no `mediarr-adult*` category
 * and no linked grab for an adult ref or a private correlation.
 */
export function hideAdultClientJob(categoryColumn: string, grabColumn: string): Predicate {
  return sql<boolean>`(lower(coalesce(${sql.ref(categoryColumn)}, '')) not like ${`${ADULT_CLIENT_CATEGORY_PREFIX}%`} and (${sql.ref(grabColumn)} is null or not exists (select 1 from grabs adult_grab where adult_grab.id = ${sql.ref(grabColumn)} and (substr(coalesce(adult_grab.resource_ref, ''), 1, ${ADULT_REF_PREFIX.length}) = ${ADULT_REF_PREFIX} or exists (select 1 from privacy_correlations pc where pc.correlation_id = adult_grab.correlation_id)))))`;
}

/** 404 for one download-client job that is adult, unless the caller is inside the privacy scope. */
export async function assertClientJobVisible(
  req: Pick<FastifyRequest, "sessionUser">,
  db: Db,
  clientId: string,
  externalId: string
): Promise<void> {
  const observed = await db
    .selectFrom("download_client_observed_jobs")
    .select(["category", "grab_id"])
    .where("client_id", "=", clientId)
    .where("external_id", "=", externalId)
    .execute();
  const grabs = await db
    .selectFrom("grabs")
    .select(["id"])
    .where("download_client_id", "=", clientId)
    .where("external_client_job_id", "=", externalId)
    .execute();
  if (observed.length === 0 && grabs.length === 0) return;
  const hidden = await adultGrabs(db);
  const adult =
    observed.some((row) => isAdultClientCategory(row.category) || (row.grab_id !== null && hidden.ids.has(row.grab_id))) ||
    grabs.some((row) => hidden.ids.has(row.id));
  if (adult && !(await privacyScope(req, db)).adult) throw adultNotFound();
}
