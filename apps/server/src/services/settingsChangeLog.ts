import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";

/**
 * ST003: central settings change history. One onResponse hook records every SUCCESSFUL settings
 * mutation, whatever route it came through, so no individual route has to remember to log.
 * Only the area, the route pattern, its parameters and the NAMES of the submitted fields are kept.
 * Values are never stored: credentials, API keys and passwords cannot land in the history.
 */

export type SettingsChangeAction = "added" | "changed" | "removed" | "applied";

export interface SettingsChangeClass {
  area: string;
  action: SettingsChangeAction;
}

/** Settings areas by route prefix (pattern without the /api/v1 prefix). Order: most specific first. */
const AREAS: readonly (readonly [RegExp, string])[] = [
  [/^\/operations\/(mode|observe)$/, "runtime"],
  [/^\/operations\/changes\/apply$/, "planned-change"],
  [/^\/operations\/undo$/, "undo"],
  [/^\/download-clients(\/|$)/, "download-clients"],
  [/^\/indexers(\/|$)/, "indexers"],
  [/^\/notifications(\/|$)/, "notifications"],
  [/^\/import-lists(\/|$)/, "import-lists"],
  [/^\/integrations(\/|$)/, "integrations"],
  [/^\/metadata\/(anime-mappings|artwork-credentials|providers)(\/|$)/, "metadata"],
  [/^\/naming\/templates(\/|$)/, "naming"],
  [/^\/policy(\/|$)/, "profiles"],
  [/^\/representation-profiles(\/|$)/, "representation-profiles"],
  [/^\/studio\/delay-profiles(\/|$)/, "delay-profiles"],
  [/^\/subtitles\/(profiles|providers|translation\/providers)(\/|$)/, "subtitles"],
  [/^\/storage\/(recycle-auto-purge|tiers)$/, "storage"],
  [/^\/system\/updates\/settings$/, "updates"],
  [/^\/creators\/extractor\/updates\/settings$/, "creators"],
  [/^\/admin\/users(\/|$)/, "users"],
  [/^\/tokens(\/|$)/, "tokens"],
  [/^\/root-folders(\/|$)/, "root-folders"],
  [/^\/automation\/(settings|new-item-rules)(\/|$)/, "automation"],
  [/^\/config\/import$/, "config-import"],
  [/^\/settings$/, "general"],
];

/**
 * Work that reads, tests, previews or runs something is not a settings change, even under a
 * settings prefix. Downloads, adoption and per-job client actions belong to activity history.
 */
const NOT_SETTINGS =
  /\/(test|test-all|retry-imports|preview|plan[a-z-]*|simulate|sync|refresh|fetch|run|sweep|search|backfill|tick|effective|for|release-lab|jobs|adoption|observe|reannounce|play-state|media-server-drift|deliveries|retention|subscriptions|stashdb-test|export|definitions\/refresh|definitions\/fetch|rollback\/plan)(\/|$)/;

const APPLY_SEGMENT = /\/(apply|import|archive|bulk|accept-drift|revoke|reset|clone|pin|disable-duplicate|disable-unused|credentials|rollback|undo|mode|observe)$/;

/** Classifies one route; null means it is not a settings change. Pure, so it is tested directly. */
export function classifySettingsChange(method: string, pattern: string): SettingsChangeClass | null {
  const upper = method.toUpperCase();
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(upper)) return null;
  const route = pattern.replace(/^\/api\/v1(?=\/)/, "");
  if (route !== "/operations/observe" && NOT_SETTINGS.test(route)) return null;
  const area = AREAS.find(([matcher]) => matcher.test(route))?.[1];
  if (!area) return null;
  if (upper === "DELETE") return { area, action: "removed" };
  if (upper === "PUT" || upper === "PATCH") return { area, action: "changed" };
  // POST: a collection root adds something; a verb segment applies an operation.
  if (APPLY_SEGMENT.test(route) || area === "planned-change" || area === "undo" || area === "config-import")
    return { area, action: "applied" };
  return { area, action: "added" };
}

const MAX_FIELDS = 40;
const MAX_FIELD_LENGTH = 80;
const MAX_PARAM_LENGTH = 200;

/** The names of the submitted top-level fields, bounded. Values are deliberately dropped. */
export function fieldNames(body: unknown): string[] {
  if (!body || typeof body !== "object" || Array.isArray(body)) return [];
  return Object.keys(body)
    .filter((key) => key.length > 0 && key.length <= MAX_FIELD_LENGTH)
    .sort()
    .slice(0, MAX_FIELDS);
}

function boundedParams(params: unknown): Record<string, string> {
  if (!params || typeof params !== "object") return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(params as Record<string, unknown>).slice(0, 10)) {
    if (typeof value === "string" || typeof value === "number")
      out[key] = String(value).slice(0, MAX_PARAM_LENGTH);
  }
  return out;
}

/** History is kept for a year; older rows are pruned opportunistically on write. */
const RETENTION_MS = 365 * 24 * 60 * 60 * 1000;

export function registerSettingsChangeLog(app: FastifyInstance, db: Db): void {
  app.addHook("onResponse", async (req, reply) => {
    if (reply.statusCode < 200 || reply.statusCode >= 300) return;
    const pattern = req.routeOptions?.url;
    if (!pattern) return;
    const kind = classifySettingsChange(req.method, pattern);
    if (!kind) return;
    try {
      await db
        .insertInto("settings_change_log")
        .values({
          id: randomUUID(),
          actor_id: req.sessionUser?.id ?? null,
          area: kind.area,
          action: kind.action,
          method: req.method.toUpperCase(),
          route: pattern.replace(/^\/api\/v1(?=\/)/, ""),
          params: JSON.stringify(boundedParams(req.params)),
          fields: JSON.stringify(fieldNames(req.body)),
          status_code: reply.statusCode,
          created_at: nowIso(),
        })
        .execute();
      if (Math.random() < 0.02)
        await db
          .deleteFrom("settings_change_log")
          .where("created_at", "<", new Date(Date.now() - RETENTION_MS).toISOString())
          .execute();
    } catch (error) {
      // History must never turn a completed change into a failed response.
      req.log.warn({ err: error }, "settings change history could not be recorded");
    }
  });
}

export interface SettingsChangeEntry {
  id: string;
  at: string;
  actor: { id: string; username: string | null } | null;
  area: string;
  action: SettingsChangeAction;
  method: string;
  route: string;
  params: Record<string, string>;
  fields: string[];
}

export interface SettingsChangePage {
  entries: SettingsChangeEntry[];
  /** Opaque cursor for the next (older) page; null when this is the oldest page. */
  next: string | null;
}

const parseJson = <T>(value: string, fallback: T): T => {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
};

/** Newest first, keyset-paginated on (created_at, id), optionally narrowed to one area. */
export async function listSettingsChanges(
  db: Db,
  options: { area?: string; cursor?: { at: string; id: string } | null; limit?: number }
): Promise<SettingsChangePage> {
  const limit = Math.max(1, Math.min(100, options.limit ?? 50));
  let query = db
    .selectFrom("settings_change_log as l")
    .leftJoin("users as u", "u.id", "l.actor_id")
    .select([
      "l.id",
      "l.actor_id",
      "u.username",
      "l.area",
      "l.action",
      "l.method",
      "l.route",
      "l.params",
      "l.fields",
      "l.created_at",
    ]);
  if (options.area) query = query.where("l.area", "=", options.area);
  if (options.cursor) {
    const { at, id } = options.cursor;
    query = query.where((eb) =>
      eb.or([eb("l.created_at", "<", at), eb.and([eb("l.created_at", "=", at), eb("l.id", "<", id)])])
    );
  }
  const rows = await query
    .orderBy("l.created_at", "desc")
    .orderBy("l.id", "desc")
    .limit(limit + 1)
    .execute();
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    entries: page.map((row) => ({
      id: row.id,
      at: row.created_at,
      actor: row.actor_id ? { id: row.actor_id, username: row.username ?? null } : null,
      area: row.area,
      action: row.action,
      method: row.method,
      route: row.route,
      params: parseJson<Record<string, string>>(row.params, {}),
      fields: parseJson<string[]>(row.fields, []),
    })),
    next:
      rows.length > limit && last
        ? Buffer.from(JSON.stringify({ at: last.created_at, id: last.id })).toString("base64url")
        : null,
  };
}

export function parseSettingsChangeCursor(value: string | undefined): { at: string; id: string } | null {
  if (!value) return null;
  const parsed = parseJson<unknown>(Buffer.from(value, "base64url").toString("utf8"), null);
  if (
    parsed &&
    typeof parsed === "object" &&
    typeof (parsed as { at?: unknown }).at === "string" &&
    typeof (parsed as { id?: unknown }).id === "string" &&
    Number.isFinite(Date.parse((parsed as { at: string }).at))
  )
    return parsed as { at: string; id: string };
  throw new Error("invalid cursor");
}
