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
  /** enabled integrations */
  integrations: readonly { id: string; kind: string }[];
  /** a partial migration cutover is active (donor tooling still owns analysis) */
  partialMigration: boolean;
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
];
