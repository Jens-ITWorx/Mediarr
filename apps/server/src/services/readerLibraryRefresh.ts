import type { Db, IntegrationsTable } from "@mediarr/database";
import { ReaderLibraryRefreshClient, type LibraryRefreshKind } from "@mediarr/integrations";
import type { SecretBox } from "@mediarr/config";
import type { HttpRequester } from "@mediarr/networking";
import { timedScan } from "./mediaServerScans.js";
import { toServerPath, type MediaServerPathMapping } from "./mediaServerDrift.js";
import { openSettings } from "./secret-fields.js";
import { deliverCalibreHandoff, type CalibreHandoffOutcome } from "./calibreHandoff.js";

/**
 * Reader-server library refresh after an import (Kavita, Komga, BookLore). Planned by the
 * `reader-library-refresh` post-processor as a `reader.library.refresh` outbox delivery, so the
 * shared outbox authorizer withholds it under deny-all/observe and an exhausted delivery lands in
 * Attention. The outcome of every request (library, time, duration, ok/failed) is recorded as the
 * integration's last scan, which the Integrations card shows. Calibre has no rescan; for it the same
 * delivery uploads the imported ebooks through the Content Server (see calibreHandoff.ts).
 */
export const READER_LIBRARY_REFRESH_TOPIC = "reader.library.refresh";
const KINDS = new Set<string>(["kavita", "komga", "booklore", "calibre"]);

/**
 * BookLore exists only for this refresh; Kavita/Komga keep it off unless the owner opts in, and
 * Calibre only receives books once the owner switches on "add after import".
 */
export function readerLibraryRefreshEnabled(kind: string, settings: Record<string, unknown>): boolean {
  if (!KINDS.has(kind)) return false;
  if (kind === "calibre") return settings.addAfterImport === true;
  return kind === "booklore" || settings.refreshAfterImport === true;
}

/** Enabled integrations for post-import planning; settings themselves never leave this function. */
export async function postImportIntegrations(
  db: Db,
  cipher: SecretBox | undefined
): Promise<{ id: string; kind: string; libraryRefresh?: boolean }[]> {
  const rows = await db.selectFrom("integrations").select(["id", "kind", "settings"]).where("enabled", "=", 1).execute();
  return rows.map((row) => {
    if (!KINDS.has(row.kind)) return { id: row.id, kind: row.kind };
    let refresh = false;
    try { refresh = readerLibraryRefreshEnabled(row.kind, openSettings(row.settings, cipher)); } catch { refresh = false; }
    return refresh ? { id: row.id, kind: row.kind, libraryRefresh: true } : { id: row.id, kind: row.kind };
  });
}

function mappingsOf(settings: Record<string, unknown>): MediaServerPathMapping[] {
  const raw = settings.pathMappings;
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.some((mapping) => !mapping || typeof mapping !== "object" ||
      typeof (mapping as MediaServerPathMapping).mediarrPath !== "string" ||
      typeof (mapping as MediaServerPathMapping).serverPath !== "string"))
    throw new Error("Reader path mappings are invalid; library refresh refused");
  return raw as MediaServerPathMapping[];
}

export interface ReaderLibraryRefreshDeps {
  db: Db;
  http: HttpRequester;
  cipher: SecretBox | undefined;
  /** the runtime's effect-gated delivery wrapper (EXTERNAL_MUTATION re-check right before sending) */
  send: <T>(work: () => Promise<T>) => Promise<T>;
}

export type ReaderLibraryRefreshOutcome =
  | { status: "skipped"; reason: "no-current-files" | "integration-unavailable" | "not-enabled" }
  | { status: "refreshed"; libraries: string[] }
  | CalibreHandoffOutcome;

export async function deliverReaderLibraryRefresh(
  deps: ReaderLibraryRefreshDeps,
  payload: unknown
): Promise<ReaderLibraryRefreshOutcome> {
  const { integrationId, paths } = (payload ?? {}) as { integrationId?: unknown; paths?: unknown };
  if (typeof integrationId !== "string" || !Array.isArray(paths) || paths.length > 4096 ||
      paths.some((p) => typeof p !== "string"))
    throw new Error("Reader library refresh payload is invalid");
  // only files that still exist as current assets; a superseded import is not announced
  const current: string[] = [];
  const unique = [...new Set(paths as string[])];
  for (let offset = 0; offset < unique.length; offset += 200) {
    const rows = await deps.db.selectFrom("file_assets").select("path")
      .where("path", "in", unique.slice(offset, offset + 200)).where("missing_since", "is", null).execute();
    current.push(...rows.map((row) => row.path));
  }
  if (current.length === 0) return { status: "skipped", reason: "no-current-files" };
  const row = await deps.db.selectFrom("integrations").selectAll().where("id", "=", integrationId).executeTakeFirst();
  if (!row || row.enabled !== 1 || !KINDS.has(row.kind)) return { status: "skipped", reason: "integration-unavailable" };
  const settings = openSettings(row.settings, deps.cipher);
  if (!readerLibraryRefreshEnabled(row.kind, settings)) return { status: "skipped", reason: "not-enabled" };
  if (row.kind === "calibre")
    return (await deliverCalibreHandoff(deps, integrationId, settings, current)) ??
      { status: "skipped", reason: "no-current-files" };
  const client = readerRefreshClient(deps.http, row, settings);
  // validate every mapping before sending anything; a bad mapping never becomes a broad scan
  const serverPaths = current.map((file) => toServerPath(file, mappingsOf(settings)));
  const results = await deps.send(() =>
    timedScan(deps.db, integrationId, "targeted", () => client.refreshPaths(serverPaths),
      (refreshed) => [...new Set(refreshed.map((result) => result.target))].join(", ") || null)
  );
  return { status: "refreshed", libraries: results.map((result) => result.libraryName) };
}

function readerRefreshClient(
  http: HttpRequester,
  row: Pick<IntegrationsTable, "kind">,
  settings: Record<string, unknown>
): ReaderLibraryRefreshClient {
  return new ReaderLibraryRefreshClient(row.kind as LibraryRefreshKind, http, {
    url: typeof settings.url === "string" ? settings.url : "",
    apiKey: typeof settings.apiKey === "string" ? settings.apiKey : "",
  });
}
