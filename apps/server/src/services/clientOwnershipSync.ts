import path from "node:path";
import type { Db, DownloadClientsTable } from "@mediarr/database";
import type { ClientConfig, DownloadClientAdapter } from "@mediarr/download-clients";
import type { OwnershipGraph, TorrentInfo } from "@mediarr/storage";

/**
 * Torrent-client discovery for the ownership graph (master TODO 127): every enabled torrent client
 * that can list a torrent's files is read (read-only) and its torrents are ingested by filesystem
 * identity. Two torrents whose files resolve to the same device+inode are then classified
 * "cross-seeded" by the graph, so removing one is proven unsafe while the other still needs the
 * bytes. A torrent loses its claim only after it is absent from two consecutive complete listings;
 * a partial, empty or collapsing listing only adds, never deactivates.
 */
const MAX_TORRENTS_PER_CLIENT = 10_000;
/** Tracker messages meaning the torrent was removed upstream (the *arr "unregistered torrent"). */
export const UNREGISTERED =
  /unregistered|not registered|torrent not found|infohash not found|torrent has been deleted/i;

export interface ClientOwnershipSummary {
  clientId: string;
  torrents: number;
  complete: boolean;
  deactivated: number;
  error?: string;
}

export async function syncClientOwnership(deps: {
  db: Db;
  ownership: Pick<OwnershipGraph, "ingestTorrent" | "deactivateOwner">;
  adapterFor: (kind: string) => DownloadClientAdapter | null;
  configFor: (client: DownloadClientsTable) => ClientConfig;
  /** client path → Mediarr path (the client's remote path mappings), or null when unmapped */
  mapPath: (client: DownloadClientsTable, reportedPath: string) => Promise<string | null>;
}): Promise<ClientOwnershipSummary[]> {
  const clients = await deps.db
    .selectFrom("download_clients")
    .selectAll()
    .where("enabled", "=", 1)
    .execute();
  const out: ClientOwnershipSummary[] = [];
  for (const client of clients) {
    const adapter = deps.adapterFor(client.kind);
    if (!adapter?.getFiles) continue;
    try {
      const config = deps.configFor(client);
      const snapshot = adapter.getJobsSnapshot ? await adapter.getJobsSnapshot(config) : null;
      const jobs = snapshot?.jobs ?? (await adapter.getJobs(config));
      if (!Array.isArray(jobs)) throw new Error("Client inventory unavailable");
      const observedAt = snapshot ? Date.parse(snapshot.observedAt) : NaN;
      let complete =
        snapshot?.complete === true &&
        snapshot.authenticated === true &&
        Number.isFinite(observedAt) &&
        observedAt <= Date.now() &&
        Date.now() - observedAt <= 60_000 &&
        jobs.length <= MAX_TORRENTS_PER_CLIENT &&
        new Set(jobs.map((job) => job.externalId.toLowerCase())).size === jobs.length;
      const torrents: TorrentInfo[] = [];
      for (const job of jobs.slice(0, MAX_TORRENTS_PER_CLIENT)) {
        const files = await adapter.getFiles(config, job.externalId).catch(() => null);
        if (!files?.length || !job.savePath) {
          complete = false;
          continue;
        }
        const content: TorrentInfo["content"] = [];
        let contentComplete = true;
        for (const file of files) {
          // Some clients (aria2) report absolute file paths; the others are relative to savePath.
          const filePath = file.path.replace(/\\/g, "/");
          const reported = path.posix.isAbsolute(filePath)
            ? filePath
            : path.posix.join(job.savePath.replace(/\\/g, "/"), filePath);
          const absPath = await deps.mapPath(client, reported);
          // A partial file list cannot replace prior physical/missing-file evidence.
          if (absPath) content.push({ relPath: file.path, absPath, sizeBytes: file.sizeBytes });
          else {
            complete = false;
            contentComplete = false;
          }
        }
        if (!contentComplete) continue;
        const trackerMessages = [
          job.trackerState ?? "",
          ...(adapter.getTrackers
            ? await adapter.getTrackers(config, job.externalId).catch(() => [])
            : []
          ).map((tracker) => tracker.status ?? ""),
        ];
        const unregistered = trackerMessages.find((message) => UNREGISTERED.test(message));
        torrents.push({
          clientId: client.id,
          hash: job.externalId,
          name: job.name,
          savePath: job.savePath,
          category: job.category,
          tags: job.tags ?? [],
          // the tracker no longer knows this torrent: it can never be completed or re-seeded
          state: unregistered ? "unregistered" : job.state,
          ...(unregistered ? { tracker: unregistered.slice(0, 200) } : {}),
          progress: job.progress,
          ratio: job.ratio,
          seedTimeSeconds: job.seedingTimeSeconds,
          content,
        });
      }
      for (const torrent of torrents) await deps.ownership.ingestTorrent(torrent);
      // File/physical inspection can take time for large clients. Re-read the full inventory
      // before treating absence as current; churn or a failed second read remains additive only.
      if (complete && adapter.getJobsSnapshot) {
        try {
          const final = await adapter.getJobsSnapshot(config),
            at = Date.parse(final.observedAt);
          const identities = (rows: typeof jobs) =>
            rows
              .map((job) => [
                job.externalId.toLowerCase(),
                job.savePath,
                job.contentPath,
                job.sizeBytes,
              ])
              .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
          complete =
            final.complete === true &&
            final.authenticated === true &&
            Number.isFinite(at) &&
            at <= Date.now() &&
            Date.now() - at <= 60_000 &&
            Array.isArray(final.jobs) &&
            final.jobs.length <= MAX_TORRENTS_PER_CLIENT &&
            JSON.stringify(identities(final.jobs)) === JSON.stringify(identities(jobs));
        } catch {
          complete = false;
        }
      }
      const known = await deps.db
        .selectFrom("owned_torrents")
        .select(["id", "state"])
        .where("client_id", "=", client.id)
        .where((eb) => eb.or([eb("state", "is", null), eb("state", "!=", "removed")]))
        .execute();
      const seen = new Set(torrents.map((torrent) => `${client.id}:${torrent.hash}`));
      const vanished = known.filter((row) => !seen.has(row.id));
      // Deactivating a claim can make bytes look unowned, so it needs strong evidence: a complete
      // listing, not an empty or collapsing one (a client still loading, a re-pointed instance), and
      // the torrent absent from two consecutive complete passes.
      const collapsed =
        (torrents.length === 0 && known.length > 0) ||
        (known.length >= 4 && vanished.length > known.length / 2);
      let deactivated = 0;
      if (complete && !collapsed) {
        for (const row of vanished) {
          if (row.state === "absent") {
            await deps.ownership.deactivateOwner({ ownerKind: "torrent", ownerRef: row.id });
            await deps.db
              .updateTable("owned_torrents")
              .set({ state: "removed" })
              .where("id", "=", row.id)
              .execute();
            deactivated++;
          } else
            await deps.db
              .updateTable("owned_torrents")
              .set({ state: "absent" })
              .where("id", "=", row.id)
              .execute();
        }
      }
      out.push({
        clientId: client.id,
        torrents: torrents.length,
        complete: complete && !collapsed,
        deactivated,
      });
    } catch (error) {
      out.push({
        clientId: client.id,
        torrents: 0,
        complete: false,
        deactivated: 0,
        error: (error as Error).message.slice(0, 300),
      });
    }
  }
  return out;
}
