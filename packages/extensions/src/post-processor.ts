/**
 * PostProcessor contract (master TODO 209). After an import, each registered post-processor plans
 * its follow-up work from the imported paths. Planning is pure: a processor returns durable steps
 * (a job to enqueue or an outbox delivery) and the runtime executes them through the shared Job
 * Engine and outbox, so a processor never touches files, the network or the database itself and a
 * processor that throws is skipped without affecting the import or the other processors.
 */
export interface PostImportContext {
  /** every path the import placed */
  importedFiles: readonly string[];
  /** paths still current for a handoff, split by consumer (see postImportHandoffPaths) */
  handoff: { tdarr: readonly string[]; mediaServer: readonly string[] };
  /** enabled integrations; `libraryRefresh` marks a reader server that wants a rescan (or, for Calibre, the book) after import */
  integrations: readonly { id: string; kind: string; libraryRefresh?: boolean }[];
  /** a partial migration cutover is active (donor tooling still owns analysis) */
  partialMigration: boolean;
  /**
   * The completed torrent behind this import, when Mediarr grabbed it through a torrent client.
   * Built-in processors only: the runtime never hands it to external plugins.
   */
  torrent?: { infoHash: string } | null;
}

export type PostProcessorStep =
  | { kind: "job"; type: string; payload: Record<string, unknown>; priority?: number }
  | { kind: "outbox"; topic: string; payload: Record<string, unknown> };

export interface PostProcessor {
  key: string;
  displayName: string;
  plan(context: PostImportContext): PostProcessorStep[];
}

export interface PostImportPlan {
  steps: (PostProcessorStep & { processor: string })[];
  failed: { processor: string; error: string }[];
}

export function planPostImport(
  context: PostImportContext,
  processors: readonly PostProcessor[]
): PostImportPlan {
  const plan: PostImportPlan = { steps: [], failed: [] };
  for (const processor of processors) {
    try {
      for (const step of processor.plan(context))
        plan.steps.push({ ...step, processor: processor.key });
    } catch (error) {
      plan.failed.push({
        processor: processor.key,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return plan;
}

const MEDIA_SERVER_KINDS = new Set(["plex", "jellyfin", "emby"]);
const READER_REFRESH_KINDS = new Set(["kavita", "komga", "booklore", "calibre"]);
/** Book, comic and manga files a reader server indexes. */
const READER_FILE = /\.(epub|kepub|pdf|mobi|azw|azw3|kfx|fb2|djvu|cbz|cbr|cb7|cbt)$/i;
/** Formats Calibre imports as books (kept in step with CALIBRE_BOOK_FORMATS in @mediarr/integrations). */
const CALIBRE_FILE =
  /\.(epub|kepub|azw|azw3|azw4|mobi|prc|pdb|pdf|fb2|fbz|djvu|djv|docx|odt|rtf|txt|txtz|htmlz|lit|lrf|chm|snb|tcr|pml|rb|cbz|cbr|cb7|cbc)$/i;

/** The built-in post-processors, in execution order. */
export const BUILT_IN_POST_PROCESSORS: readonly PostProcessor[] = [
  {
    key: "media-truth",
    displayName: "Media Truth analysis",
    plan: (context) =>
      context.partialMigration || context.importedFiles.length === 0
        ? []
        : [
            {
              kind: "job",
              type: "media.analyze",
              payload: { paths: [...context.importedFiles] },
              // low priority: analysis never blocks imports
              priority: -10,
            },
          ],
  },
  {
    key: "tdarr-scan",
    displayName: "Tdarr scan handoff",
    plan: (context) =>
      context.handoff.tdarr.length === 0
        ? []
        : context.integrations
            .filter((target) => target.kind === "tdarr")
            .map((target) => ({
              kind: "outbox" as const,
              topic: "tdarr.scan",
              payload: { integrationId: target.id, paths: [...context.handoff.tdarr] },
            })),
  },
  {
    key: "media-server-refresh",
    displayName: "Media server refresh",
    plan: (context) =>
      context.handoff.mediaServer.length === 0
        ? []
        : context.integrations
            .filter((target) => MEDIA_SERVER_KINDS.has(target.kind))
            .map((target) => ({
              kind: "outbox" as const,
              topic: "mediaserver.refresh",
              payload: { integrationId: target.id, paths: [...context.handoff.mediaServer] },
            })),
  },
  {
    key: "cross-seed",
    displayName: "cross-seed search",
    // Optional: only when a cross-seed daemon is configured and the import came from a torrent
    // Mediarr grabbed itself. cross-seed gets the infohash, never a library path.
    plan: (context) =>
      !context.torrent || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(context.torrent.infoHash)
        ? []
        : context.integrations
            .filter((target) => target.kind === "cross-seed")
            .map((target) => ({
              kind: "outbox" as const,
              topic: "crossseed.notify",
              payload: { integrationId: target.id, infoHash: context.torrent!.infoHash.toLowerCase() },
            })),
  },
  {
    key: "reader-library-refresh",
    displayName: "Reader library refresh",
    plan: (context) => {
      // a partial cutover only admits Tdarr/media-server handoffs; the donor owns the rest
      if (context.partialMigration) return [];
      // Calibre receives the ebook itself (it has no rescan), so it gets its own format list
      return context.integrations
        .filter((target) => READER_REFRESH_KINDS.has(target.kind) && target.libraryRefresh === true)
        .map((target) => ({
          target,
          paths: context.importedFiles.filter((file) => (target.kind === "calibre" ? CALIBRE_FILE : READER_FILE).test(file)),
        }))
        .filter(({ paths }) => paths.length > 0)
        .map(({ target, paths }) => ({
          kind: "outbox" as const,
          topic: "reader.library.refresh",
          payload: { integrationId: target.id, paths },
        }));
    },
  },
];
