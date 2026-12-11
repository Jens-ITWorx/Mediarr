import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { nowIso, type Db } from "@mediarr/database";
import { SECRET_KEY_RE } from "./secret-fields.js";

/**
 * ST092 — how old each stored secret is, never what it is. A response hook records WHEN a request
 * set a new secret value (owner + time + actor only; the value is inspected in memory to tell a new
 * value from "keep"/clear and is never stored, hashed or measured). The age read combines that
 * ledger with the owner's creation time; a secret older than the ledger is reported as a range.
 */
export type SecretOwnerKind = "indexer" | "download-client" | "integration";

const REDACTED = "•••";
const isNewValue = (value: unknown) =>
  typeof value === "string" && value.trim().length > 0 && value !== REDACTED;

/** Whether a request body carries a new secret value (top level or inside `settings`). */
export function bodySetsSecret(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const record = body as Record<string, unknown>;
  for (const key of ["apiKey", "password"])
    if (isNewValue(record[key])) return true;
  const settings = record.settings;
  if (settings && typeof settings === "object" && !Array.isArray(settings))
    for (const [key, value] of Object.entries(settings as Record<string, unknown>))
      if (SECRET_KEY_RE.test(key) && isNewValue(value)) return true;
  return false;
}

const OWNER_ROUTES: readonly (readonly [string, SecretOwnerKind])[] = [
  ["/api/v1/indexers/:id", "indexer"],
  ["/api/v1/download-clients/:id", "download-client"],
  ["/api/v1/download-clients/:id/credentials", "download-client"],
  ["/api/v1/integrations/:id", "integration"],
];

/** Pure: the secret owner a successful request updated, or null when it set no secret. */
export function secretSetOwner(
  method: string,
  pattern: string,
  params: unknown,
  body: unknown
): { kind: SecretOwnerKind; id: string } | null {
  if (!["PUT", "POST", "PATCH"].includes(method.toUpperCase())) return null;
  const kind = OWNER_ROUTES.find(([route]) => route === pattern)?.[1];
  const id = (params as { id?: unknown } | null)?.id;
  if (!kind || typeof id !== "string" || !id) return null;
  return bodySetsSecret(body) ? { kind, id } : null;
}

export function registerSecretSetTracking(app: FastifyInstance, db: Db): void {
  app.addHook("onResponse", async (req, reply) => {
    if (reply.statusCode < 200 || reply.statusCode >= 300) return;
    const pattern = req.routeOptions?.url;
    if (!pattern) return;
    const owner = secretSetOwner(req.method, pattern, req.params, req.body);
    if (!owner) return;
    try {
      await db
        .insertInto("secret_set_events")
        .values({
          id: randomUUID(),
          owner_kind: owner.kind,
          owner_id: owner.id,
          actor_id: req.sessionUser?.id ?? null,
          set_at: nowIso(),
        })
        .execute();
    } catch (error) {
      req.log.warn({ err: error }, "secret age could not be recorded");
    }
  });
}

export interface SecretAge {
  kind: SecretOwnerKind;
  id: string;
  name: string;
  /** exact: set at `setAt`; range: set somewhere between `earliest` and `latest` */
  precision: "exact" | "range";
  setAt: string | null;
  earliest: string;
  latest: string;
  /** whole days since it was set (exact) or at least this many days (range) */
  ageDays: number;
}

/** Pure: the age statement for one stored secret. */
export function secretAge(input: {
  createdAt: string;
  lastSetAt: string | null;
  trackingSince: string | null;
  now: Date;
}): Pick<SecretAge, "precision" | "setAt" | "earliest" | "latest" | "ageDays"> {
  const days = (iso: string) => Math.max(0, Math.floor((input.now.getTime() - Date.parse(iso)) / 86_400_000));
  const exact = (at: string) => ({ precision: "exact" as const, setAt: at, earliest: at, latest: at, ageDays: days(at) });
  if (input.lastSetAt && input.lastSetAt >= input.createdAt) return exact(input.lastSetAt);
  if (input.trackingSince && input.createdAt >= input.trackingSince) return exact(input.createdAt);
  const latest = input.trackingSince ?? input.now.toISOString();
  return { precision: "range", setAt: null, earliest: input.createdAt, latest, ageDays: days(latest) };
}

const hasSecretSetting = (json: string): boolean => {
  try {
    const value = JSON.parse(json) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    return Object.entries(value as Record<string, unknown>).some(
      ([key, entry]) => SECRET_KEY_RE.test(key) && entry !== null && entry !== undefined && entry !== ""
    );
  } catch {
    return false;
  }
};

/** Every stored secret with its age, oldest first. Admin-only read; no value ever leaves. */
export async function readSecretAges(db: Db, now = new Date()): Promise<{ trackingSince: string | null; secrets: SecretAge[] }> {
  const tracking = await db.selectFrom("app_settings").select("value").where("key", "=", "secrets.trackingSince").executeTakeFirst();
  let trackingSince: string | null = null;
  try {
    const parsed = tracking ? (JSON.parse(tracking.value) as unknown) : null;
    if (typeof parsed === "string" && Number.isFinite(Date.parse(parsed))) trackingSince = parsed;
  } catch {
    trackingSince = null;
  }
  const owners: { kind: SecretOwnerKind; id: string; name: string; createdAt: string }[] = [];
  for (const row of await db.selectFrom("indexers").select(["id", "name", "api_key", "settings", "created_at"]).execute())
    if (row.api_key || hasSecretSetting(row.settings))
      owners.push({ kind: "indexer", id: row.id, name: row.name, createdAt: row.created_at });
  for (const row of await db
    .selectFrom("download_clients")
    .select(["id", "name", "password", "api_key", "settings", "created_at"])
    .execute())
    if (row.password || row.api_key || hasSecretSetting(row.settings))
      owners.push({ kind: "download-client", id: row.id, name: row.name, createdAt: row.created_at });
  for (const row of await db.selectFrom("integrations").select(["id", "name", "settings", "created_at"]).execute())
    if (hasSecretSetting(row.settings))
      owners.push({ kind: "integration", id: row.id, name: row.name, createdAt: row.created_at });
  const events = owners.length
    ? await db
        .selectFrom("secret_set_events")
        .select(["owner_kind", "owner_id", "set_at"])
        .where("owner_id", "in", owners.map((owner) => owner.id))
        .execute()
    : [];
  const latest = new Map<string, string>();
  for (const event of events) {
    const key = `${event.owner_kind}:${event.owner_id}`;
    if ((latest.get(key) ?? "") < event.set_at) latest.set(key, event.set_at);
  }
  const secrets = owners
    .map((owner) => ({
      kind: owner.kind,
      id: owner.id,
      name: owner.name,
      ...secretAge({
        createdAt: owner.createdAt,
        lastSetAt: latest.get(`${owner.kind}:${owner.id}`) ?? null,
        trackingSince,
        now,
      }),
    }))
    .sort((a, b) => b.ageDays - a.ageDays || a.name.localeCompare(b.name));
  return { trackingSince, secrets };
}
