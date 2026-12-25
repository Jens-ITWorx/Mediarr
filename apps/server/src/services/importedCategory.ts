import type { Db, DownloadClientsTable } from "@mediarr/database";
import type { ClientConfig, DownloadClientAdapter } from "@mediarr/download-clients";
import type { EffectCapability } from "@mediarr/effects";

export interface ImportedCategoryDeps {
  db: Db;
  adapterFor: (kind: string) => DownloadClientAdapter | null;
  configFor: (client: DownloadClientsTable) => ClientConfig;
  /** EXTERNAL_MUTATION grant for download.setCategory; null when the runtime mode withholds it. */
  authorize: () => Promise<EffectCapability | null>;
}

export type ImportedCategoryOutcome =
  | { status: "applied"; category: string; clientId: string }
  | { status: "skipped"; reason: string }
  | { status: "failed"; reason: string; clientId: string };

/** The client's "category after import" setting (Radarr/Sonarr movieImportedCategory/tvImportedCategory). */
export function importedCategoryOf(settings: string | null): string | null {
  try {
    const parsed: unknown = JSON.parse(settings ?? "{}");
    const value = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>).importedCategory : null;
    return typeof value === "string" && value.trim() && value.trim().length <= 200 ? value.trim() : null;
  } catch {
    return null;
  }
}

/**
 * After a successful import, move the torrent behind the grab to the client's post-import
 * category. Never throws: the import already succeeded and stays succeeded.
 */
export async function applyImportedCategory(deps: ImportedCategoryDeps, grabId: string): Promise<ImportedCategoryOutcome> {
  const row = await deps.db
    .selectFrom("grabs")
    .innerJoin("download_clients", "download_clients.id", "grabs.download_client_id")
    .selectAll("download_clients")
    .select(["grabs.external_client_job_id as externalId"])
    .where("grabs.id", "=", grabId)
    .executeTakeFirst();
  if (!row) return { status: "skipped", reason: "no download client" };
  const category = importedCategoryOf(row.settings);
  if (!category) return { status: "skipped", reason: "no category after import set" };
  if (!row.externalId) return { status: "skipped", reason: "the client job is unknown" };
  const { externalId, ...client } = row;
  if (category === client.category) return { status: "skipped", reason: "already in that category" };
  const adapter = deps.adapterFor(client.kind);
  if (!adapter?.setCategory || !adapter.capabilities.supportsSetCategory)
    return { status: "skipped", reason: `${client.kind} cannot change a category` };
  const cap = await deps.authorize();
  if (!cap) return { status: "skipped", reason: "external changes are withheld in this mode" };
  try {
    await adapter.setCategory(cap, deps.configFor(client as DownloadClientsTable), externalId, category);
    return { status: "applied", category, clientId: client.id };
  } catch (error) {
    return { status: "failed", clientId: client.id, reason: (error instanceof Error ? error.message : String(error)).slice(0, 300) };
  }
}
