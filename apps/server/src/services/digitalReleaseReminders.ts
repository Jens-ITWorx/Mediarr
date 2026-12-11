import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import { EventLog, Outbox, type JobContext } from "@mediarr/jobs";
import { normalizeEvent, NotificationRouter } from "@mediarr/notifications";
import { videoLibraryVisibilityPredicate } from "./videoLibraryFilters.js";
import { isExtensionEnabled } from "./extensionToggles.js";

const KEY = "notifications.digitalRelease";
const CURSOR = `${KEY}.cursor`;
const KIND = "digital-release-reminder";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const configSchema = z.object({ enabled: z.boolean(), region: z.string().regex(/^[A-Z]{2}$/u) }).strict();
export const digitalReleaseSettingsBody = configSchema.extend({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/u) }).strict();
export async function readDigitalReleaseSettings(db: Db) {
  const row = await db.selectFrom("app_settings").select(["value", "updated_at"]).where("key", "=", KEY).executeTakeFirst();
  let parsed: unknown = null; try { parsed = JSON.parse(row?.value ?? "null"); } catch { /* No malformed policy opts into outgoing reminders. */ }
  const config = configSchema.safeParse(parsed);
  return { ...(config.success ? config.data : { enabled: false, region: "BE" }), revision: hash(row ?? null), notificationsEnabled: await isExtensionEnabled(db, "mediarr.notifications") };
}
export async function saveDigitalReleaseSettings(db: Db, input: z.infer<typeof digitalReleaseSettingsBody>, authorize: (trx: Db) => Promise<void>) {
  const body = digitalReleaseSettingsBody.parse(input);
  return db.transaction().execute(async trx => {
    await authorize(trx);
    if ((await readDigitalReleaseSettings(trx)).revision !== body.expectedRevision) throw new AppError(ErrorCode.CONFLICT, "Release reminder settings changed; reload before saving", 409);
    const value = JSON.stringify({ enabled: body.enabled, region: body.region }), at = nowIso();
    await trx.insertInto("app_settings").values({ key: KEY, value, updated_at: at }).onConflict(c => c.column("key").doUpdateSet({ value, updated_at: at })).execute();
    await authorize(trx); return readDigitalReleaseSettings(trx);
  });
}
/** The earliest actual TMDB digital date for the selected region, with no worldwide/date guess. */
export function recordedDigitalDate(value: string | null, region: string): string | null {
  if (!value || Buffer.byteLength(value) > 256 * 1024) return null;
  let parsed: unknown; try { parsed = JSON.parse(value); } catch { return null; }
  if (!Array.isArray(parsed) || parsed.length > 2000) return null;
  const dates: string[] = [];
  for (const row of parsed) {
    if (!row || typeof row !== "object" || row.type !== 4 || row.region !== region || typeof row.date !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T00:00:00(?:\.000)?Z)?$/u.test(row.date)) continue;
    const day = row.date.slice(0, 10), at = Date.parse(`${day}T00:00:00Z`);
    if (Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === day) dates.push(day);
  }
  return dates.sort()[0] ?? null;
}
async function lock(db: Db) {
  if (isPostgresDb(db)) await sql`select pg_advisory_xact_lock(80868021)`.execute(db);
  else await db.updateTable("app_settings").set({ value: sql<string>`value` }).where("key", "=", "runtime.denyAllSideEffects").execute();
}
type Options = { now?: Date; ctx?: JobContext; authorize: (trx: Db) => Promise<void> };
/** Existing notifications.sweep owns execution. Incident, outbox and dedupe receipt commit together. */
export async function sweepDigitalReleaseReminders(db: Db, options: Options) {
  const now = options.now ?? new Date(), day = now.toISOString().slice(0, 10), config = await readDigitalReleaseSettings(db);
  const result = { scanned: 0, due: 0, queued: 0, held: 0, alreadyRecorded: 0, unrouted: 0 };
  if (!config.enabled || !config.notificationsEnabled) return result;
  options.ctx?.signal.throwIfAborted(); await options.ctx?.assertActive?.();
  const execution = options.ctx ? await db.selectFrom("jobs").select("execution_generation").where("id", "=", options.ctx.jobId).executeTakeFirst() : null;
  if (options.ctx && !execution) throw new Error("Current reminder execution is unavailable");
  const current = async (trx: Db) => {
    options.ctx?.signal.throwIfAborted(); await options.authorize(trx);
    if (options.ctx) {
      const job = await trx.selectFrom("jobs").select(["status", "execution_generation", "lease_expires_at"]).where("id", "=", options.ctx.jobId).executeTakeFirst();
      if (!job || job.status !== "running" || job.execution_generation !== execution!.execution_generation || !job.lease_expires_at || job.lease_expires_at <= nowIso()) throw new Error("Reminder execution ownership changed");
    }
    if ((await readDigitalReleaseSettings(trx)).revision !== config.revision) throw new AppError(ErrorCode.CONFLICT, "Release reminder configuration changed", 409);
  };
  let after = "";
  try {
    const row = await db.selectFrom("app_settings").select("value").where("key", "=", CURSOR).executeTakeFirst();
    const saved = JSON.parse(row?.value ?? "null");
    if (saved?.day === day && saved.region === config.region && typeof saved.after === "string" && /^[0-9a-f-]{36}$/iu.test(saved.after)) after = saved.after;
  } catch { /* A damaged observation cursor restarts a bounded, receipt-deduplicated pass. */ }
  const movies = await db.selectFrom("movies").select("identity_id").where("monitored", "=", 1)
    .where("identity_id", ">", after).where(videoLibraryVisibilityPredicate("movie", false)).orderBy("identity_id").limit(101).execute();
  for (const movie of movies.slice(0, 100)) {
    options.ctx?.signal.throwIfAborted(); await options.ctx?.assertActive?.(); result.scanned++;
    const status = await db.transaction().execute(async trx => {
      await lock(trx); await current(trx);
      if (!await isExtensionEnabled(trx, "mediarr.notifications")) return null;
      const row = await trx.selectFrom("movies").innerJoin("metadata_fields as a", "a.identity_id", "movies.identity_id")
        .select(["movies.title", "a.source_provider", "a.source_id", "a.stale", "a.confidence", "a.fetched_at",
          sql<string | null>`case when length(a.value) <= 262144 then a.value else null end`.as("value")])
        .where("movies.identity_id", "=", movie.identity_id).where("movies.monitored", "=", 1).where("a.field", "=", "availability")
        .where(videoLibraryVisibilityPredicate("movie", false)).executeTakeFirst();
      if (!row || row.source_provider !== "tmdb" || row.stale !== 0 || row.confidence < 0.7 || !Number.isFinite(Date.parse(row.fetched_at)) || Date.parse(row.fetched_at) > now.getTime() || recordedDigitalDate(row.value, config.region) !== day) return null;
      const aliases = await trx.selectFrom("external_aliases").select(["value", "verified_at", "confidence"]).where("identity_id", "=", movie.identity_id).where("provider", "=", "tmdb").where("namespace", "=", "movie").limit(2).execute();
      if (aliases.length !== 1 || !aliases[0]!.verified_at || aliases[0]!.confidence < 0.7 || !/^[1-9]\d*$/u.test(aliases[0]!.value) || row.source_id !== aliases[0]!.value) return null;
      const conflicting = await trx.selectFrom("external_aliases").select("id").where("provider", "=", "tmdb").where("namespace", "=", "movie").where("value", "=", aliases[0]!.value).where("identity_id", "!=", movie.identity_id).executeTakeFirst();
      const unresolved = await trx.selectFrom("identity_conflicts").select("id").where("provider", "=", "tmdb").where("namespace", "=", "movie").where("status", "=", "open").where(eb => eb.or([eb("identity_a", "=", movie.identity_id), eb("identity_b", "=", movie.identity_id)])).executeTakeFirst();
      if (conflicting || unresolved) return null;
      const receiptId = `digital-release:${hash([movie.identity_id, day, config.region])}`;
      if (await trx.selectFrom("config_docs").select("id").where("id", "=", receiptId).executeTakeFirst()) return "already" as const;
      const file = await trx.selectFrom("movie_editions as e").innerJoin("movie_edition_files as f", "f.edition_id", "e.id").innerJoin("file_assets as a", "a.id", "f.file_asset_id").select("a.id").where("e.movie_identity_id", "=", movie.identity_id).where("a.missing_since", "is", null).executeTakeFirst();
      const grab = await trx.selectFrom("grabs").select("id").where("resource_ref", "=", `movie:${movie.identity_id}`).where("status", "in", ["sent", "downloading", "completed"]).executeTakeFirst();
      const recordedState = file ? "A library file is recorded as present." : grab ? "An active or completed download is recorded; import is not confirmed." : "No present library file or active download is recorded. This does not prove no indexer release exists.";
      const title = `${row.title.slice(0, 500)} — ${day}`, detail = `Recorded TMDB digital date ${day} (${config.region}); metadata observed ${row.fetched_at}. ${recordedState}`;
      const raw = { type: "movie.digital-release.reminder", resourceRef: `movie:${movie.identity_id}`, correlationId: receiptId, occurredAt: now.toISOString(), payload: { title, detail } };
      const router = new NotificationRouter(trx), normalized = normalizeEvent(raw)!;
      const routed = await router.route(normalized, now);
      if (!routed.decisions.length) return "unrouted" as const;
      const event = await new EventLog(trx).append(raw.type, { resourceRef: raw.resourceRef, correlationId: receiptId, payload: { title, detail, day, region: config.region } });
      let queued = 0;
      for (const decision of routed.decisions) {
        if (decision.action !== "deliver") continue;
        const payload = await router.messageFor(decision.incidentId); if (!payload) throw new Error("Reminder notification payload is unavailable");
        await new Outbox(trx).enqueue("notification", { targetId: decision.targetId, incidentId: decision.incidentId, message: { event: payload.eventClass, title: `Mediarr: ${payload.title}`, body: payload.body, resourceRef: payload.resourceRef, occurredAt: payload.occurredAt, severity: payload.severity } }, { dedupeKey: `incident:${decision.incidentId}` });
        queued++;
      }
      await trx.insertInto("config_docs").values({ id: receiptId, kind: KIND, version: 1, content: JSON.stringify({ movieId: movie.identity_id, day, region: config.region, eventId: event.id }), source: "notifications.digital-release", source_detail: null, comment: null, applied_at: now.toISOString(), created_at: now.toISOString() }).execute();
      await current(trx); return queued ? "queued" as const : "held" as const;
    });
    if (status) result.due++;
    if (status === "queued") result.queued++; else if (status === "held") result.held++; else if (status === "already") result.alreadyRecorded++; else if (status === "unrouted") result.unrouted++;
  }
  const next = movies.length > 100 ? movies[99]!.identity_id : "";
  await db.transaction().execute(async trx => {
    await lock(trx); await current(trx);
    const value = JSON.stringify({ day, region: config.region, after: next }), at = nowIso();
    await trx.insertInto("app_settings").values({ key: CURSOR, value, updated_at: at }).onConflict(c => c.column("key").doUpdateSet({ value, updated_at: at })).execute();
  });
  return result;
}
