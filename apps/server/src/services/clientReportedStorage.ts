import { createHash } from "node:crypto";
import { z } from "zod";
import type { Db, DownloadClientsTable, DownloadClientHealthTable, Selectable } from "@mediarr/database";
import type { SecretBox } from "@mediarr/config";
import type { ClientReportedStorage } from "@mediarr/contracts/list-responses";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { openSettings, sealSettings } from "./secret-fields.js";

export const DEFAULT_STORAGE_WARNING_BYTES = 20 * 1024 ** 3;
export const storageWarningBody = z.object({ minFreeBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), expectedRevision: z.string().min(1).max(64) }).strict();
const bytes = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
export const clientStorageEvidence = z.object({ version: z.literal(1), observedAt: z.string().datetime(), configBinding: z.string().regex(/^[a-f0-9]{64}$/),
  status: z.enum(["reported", "unsupported", "read-failed"]), folders: z.array(z.object({ role: z.enum(["default-save", "incomplete", "complete"]),
    freeBytes: bytes.nullable(), totalBytes: bytes.nullable(), approximate: z.boolean() }).strict()).max(2) }).strict();

/** Internal configuration digest, never returned to API consumers. */
export function clientStorageBinding(row: DownloadClientsTable): string {
  return createHash("sha256").update(JSON.stringify([1, row.id, row.kind, row.host, row.port, row.use_ssl, row.url_base,
    row.username, row.password, row.api_key, row.settings])).digest("hex");
}

export function reportedClientStorage(row: DownloadClientsTable, health: Selectable<DownloadClientHealthTable> | undefined,
  box: SecretBox | undefined, supported: boolean, now = Date.now()): ClientReportedStorage {
  let minFreeBytes = DEFAULT_STORAGE_WARNING_BYTES;
  let settingsReadable = true;
  try {
    const configured = openSettings(row.settings, box).downloadSpaceMinFreeBytes;
    if (typeof configured === "number" && Number.isSafeInteger(configured) && configured >= 0) minFreeBytes = configured;
  } catch { settingsReadable = false; }
  const warning = { minFreeBytes, enabled: minFreeBytes > 0, revision: row.updated_at };
  const unknown = (reason: NonNullable<ClientReportedStorage["reason"]>): ClientReportedStorage => ({ source: "client-api", scope: "configured-default-folders",
    state: "unknown", reason, observedAt: null, folders: [], warning });
  if (!supported) return unknown("unsupported");
  if (!settingsReadable) return unknown("configuration-changed");
  const parsed = clientStorageEvidence.safeParse((() => { try { return JSON.parse(health?.storage_evidence ?? "null") as unknown; } catch { return null; } })());
  if (!parsed.success) return unknown("not-reported");
  const evidence = parsed.data;
  if (evidence.configBinding !== clientStorageBinding(row)) return unknown("configuration-changed");
  const at = Date.parse(evidence.observedAt), okAt = Date.parse(health?.last_ok_at ?? "");
  if (!Number.isFinite(at) || at > now || now - at > 10 * 60_000) return unknown("stale");
  if (row.enabled !== 1 || health?.state !== "healthy" || !Number.isFinite(okAt) || okAt < at || okAt > now) return unknown("client-unhealthy");
  if (evidence.status !== "reported") return unknown(evidence.status);
  if (new Set(evidence.folders.map(folder => folder.role)).size !== evidence.folders.length) return unknown("not-reported");
  const folders = evidence.folders.map(folder => {
    // A contradictory total cannot make an invalid reading appear healthy.
    const freeBytes = folder.totalBytes !== null && (folder.totalBytes <= 0 || (folder.freeBytes !== null && folder.freeBytes > folder.totalBytes)) ? null : folder.freeBytes;
    return { ...folder, freeBytes, state: freeBytes === null ? "unknown" as const : minFreeBytes === 0 ? "disabled" as const : freeBytes < minFreeBytes ? "low" as const : "ok" as const };
  });
  if (!folders.some(folder => folder.freeBytes !== null)) return unknown("not-reported");
  return { source: "client-api", scope: "configured-default-folders", state: "reported", reason: null, observedAt: evidence.observedAt, folders, warning };
}

/** Only this threshold changes. Fresh authority and a row CAS protect the existing sealed settings. */
export async function saveStorageWarning(db: Db, id: string, input: z.infer<typeof storageWarningBody>, box: SecretBox | undefined,
  authorize: (trx: Db) => Promise<void>): Promise<{ ok: true }> {
  return db.transaction().execute(async trx => {
    await authorize(trx);
    const row = await trx.selectFrom("download_clients").selectAll().where("id", "=", id).executeTakeFirst();
    if (!row) throw new AppError(ErrorCode.NOT_FOUND, "Download client not found", 404);
    if (row.updated_at !== input.expectedRevision) throw new AppError(ErrorCode.CONFLICT, "Client configuration changed; refresh before saving.", 409);
    const settings = openSettings(row.settings, box);
    const previousAt = Date.parse(row.updated_at);
    const nextAt = new Date(Math.max(Date.now(), Number.isFinite(previousAt) ? previousAt + 1 : 0)).toISOString();
    const result = await trx.updateTable("download_clients").set({ settings: sealSettings({ ...settings, downloadSpaceMinFreeBytes: input.minFreeBytes }, box), updated_at: nextAt })
      .where("id", "=", id).where("updated_at", "=", row.updated_at).where("settings", "=", row.settings).executeTakeFirst();
    if (result.numUpdatedRows !== 1n) throw new AppError(ErrorCode.CONFLICT, "Client configuration changed; refresh before saving.", 409);
    return { ok: true };
  });
}
