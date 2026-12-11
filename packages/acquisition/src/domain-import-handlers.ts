import path from "node:path";
import { type Db, type GrabsTable } from "@mediarr/database";
import { DomainBehaviorRegistry, getDomain } from "@mediarr/domain";
import { importComicGrabFiles, readComicImportAcquisitionWitness } from "@mediarr/comics";
import { importBookGrabFiles } from "@mediarr/books";
import type { ContainedMapping } from "@mediarr/storage";
import type {
  OrchestratorDeps,
  AcquisitionOrchestrator,
  ImportResult,
  PreparedAcquisitionOutput,
} from "./orchestrator.js";
import { normalizeBookFormat } from "./domain-target-handlers.js";
import { recordGrabImportCompletion } from "./import-completion.js";
import {
  importAcquiredAudiobook,
  preflightAcquiredAudiobookImport,
  type AcquiredAudiobookImportDeps,
  type AcquiredAudiobookImportResult,
} from "./audiobook-import.js";

type ImportOptions = NonNullable<Parameters<AcquisitionOrchestrator["importCompleted"]>[1]>;
type LinkedGrab = GrabsTable & { resource_ref: string };
interface PreflightContext {
  grab: LinkedGrab;
  opts: ImportOptions;
}
interface OutputContext extends PreflightContext {
  localOutput: string;
  outputMapping: ContainedMapping;
}
interface PreparedContext extends OutputContext {
  importOutput: string;
  prepared: PreparedAcquisitionOutput | null;
}
type PreflightResult =
  | { kind: "result"; result: ImportResult }
  | {
      kind: "continue";
      audioImport: AcquiredAudiobookImportDeps;
      audioResumePlanId: string | null;
    };
export interface AcquisitionImportPorts {
  preflight: (context: PreflightContext) => Promise<PreflightResult>;
  unprepared: (context: OutputContext) => Promise<ImportResult>;
  prepared: (context: PreparedContext) => Promise<ImportResult>;
}
export const audioReview = (reason: string): ImportResult => ({
  status: "needs_review",
  planId: null,
  importedFiles: [],
  replacedFiles: [],
  reason,
});
export const audioResult = (result: AcquiredAudiobookImportResult): ImportResult => ({
  status: result.status === "imported" ? "imported" : "needs_review",
  planId: result.planId,
  importedFiles: result.files,
  replacedFiles: [],
  reason: result.reason,
});

/** Domain import adapters retain their original authority, preservation and journal paths. */
export function createAcquisitionImportRegistry(
  deps: OrchestratorDeps,
  services: {
    isSeedingSource: (grab: GrabsTable) => Promise<boolean>;
    markGrabFailed: (grab: GrabsTable, reason: string) => Promise<void>;
  }
) {
  const { isSeedingSource, markGrabFailed } = services;
  const registry = new DomainBehaviorRegistry<AcquisitionImportPorts>();
  registry.register({
    declaration: getDomain("audiobook"),
    resourceKinds: ["audiobook-edition"],
    ports: {
      preflight: async ({ grab, opts }) => {
        const grabId = grab.id;
        let audioResumePlanId: string | null = null;
        const resolveCurrent = deps.resolveAudiobookIntent;
        const authorizeMetadata = deps.audiobookImportMetadataCapability;
        const root = deps.libraryRoots.audiobook;
        const assertLease = opts.assertActive;
        if (!resolveCurrent || !authorizeMetadata || !root || !opts.jobId || !assertLease)
          return {
            kind: "result",
            result: audioReview(
              "Audio import requires original intent, configured domain root and an active import job lease"
            ),
          };
        const assertActive = async (trx?: Db) => {
          if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("Audio import cancelled");
          await assertLease(trx);
        };
        await assertActive();
        if (deps.verifyImportResources && !(await deps.verifyImportResources([grab.resource_ref])))
          return {
            kind: "result",
            result: audioReview("Audio target is outside the current import scope"),
          };
        if (
          grab.status !== "imported" &&
          (await deps.keepsExistingCopy?.(grab.resource_ref, null, {
            id: grab.id,
            correlationId: grab.correlation_id,
            importPlanId: grab.import_plan_id,
          }))
        ) {
          await deps.events.append("import.existing_kept", {
            ...(grab.correlation_id ? { correlationId: grab.correlation_id } : {}),
            resourceRef: grab.resource_ref,
            payload: { grabId: grab.id, reason: "the audiobook edition already has a copy" },
          });
          return {
            kind: "result",
            result: audioReview(
              "kept existing: the audiobook edition already has a copy; nothing was placed"
            ),
          };
        }
        const audioImport: AcquiredAudiobookImportDeps = {
          db: deps.db,
          expectedLibraryRoot: root,
          ...(deps.audiobookImportCompletion ? { onImported: deps.audiobookImportCompletion } : {}),
          resolveCurrent,
          ...(deps.verifyAudiobookDesiredScope
            ? { verifyAudiobookDesiredScope: deps.verifyAudiobookDesiredScope }
            : {}),
          authorizeMetadata,
          assertActive,
          authorizeWrite: async () => {
            await assertActive();
            if (
              deps.verifyImportResources &&
              !(await deps.verifyImportResources([grab.resource_ref!]))
            )
              return null;
            return deps.filesystemWriteCapability();
          },
          importPolicy: deps.importPolicy,
          ...(deps.audiobookProbeRunner ? { probeRunner: deps.audiobookProbeRunner } : {}),
          ...(deps.verifyTarget ? { verifyTarget: deps.verifyTarget } : {}),
        };
        const preflight = await preflightAcquiredAudiobookImport(audioImport, { grabId });
        if (preflight.status !== "ready") return { kind: "result", result: audioResult(preflight) };
        audioResumePlanId = preflight.planId;
        if (!preflight.requiresSources)
          return {
            kind: "result",
            result: audioResult(await importAcquiredAudiobook(audioImport, { grabId })),
          };
        return { kind: "continue", audioImport, audioResumePlanId };
      },
    },
  });
  registry.register({
    declaration: getDomain("comic"),
    resourceKinds: ["comic-issue", "comic-volume"],
    ports: {
      unprepared: async ({ grab, opts, localOutput, outputMapping }) => {
        const preserveSource = await isSeedingSource(grab);
        // Opt-in ComicInfo tagging of the library copy (TODO 303); the download itself is untouched.
        const tagSetting = await deps.db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", "comics.writeComicInfo")
          .executeTakeFirst();
        const acquisitionWitness = await readComicImportAcquisitionWitness(deps.db, grab.id);
        const result = await importComicGrabFiles(deps.db, {
          acquisitionWitness,
          completionAuthority: {
            ...(opts.jobId ? { jobId: opts.jobId } : {}), operationRef: `grab:${grab.id}`,
            ...(opts.signal ? { signal: opts.signal } : {}),
            authorizeMutation: trx => deps.domainImportMetadataCapability?.(trx) ?? Promise.resolve(null),
            assertCurrent: async trx => { await opts.assertActive?.(trx); },
          },
          ...(deps.domainImportStageRoot ? { stageDir: path.join(deps.domainImportStageRoot, "comics") } : {}),
          writeComicInfo: tagSetting?.value === "true",
          ...(opts.assertActive ? { assertActive: opts.assertActive } : {}),
          authorizeWrite: deps.filesystemWriteCapability,
          outputPath: localOutput,
          sourceRoot: outputMapping.root,
          resourceRef: grab.resource_ref,
          libraryRoot:
            deps.libraryRoots.comic ?? path.join(deps.libraryRoots.movie, "..", "comics"),
          importPolicy: deps.importPolicy,
          preserveSource,
        });
        if (result.status === "review")
          return {
            status: "needs_review",
            planId: null,
            importedFiles: result.importedFiles,
            replacedFiles: [],
            reason: result.reason,
          };
        if (result.status !== "imported") {
          await markGrabFailed(grab, result.reason ?? "comic import failed");
          return {
            status: "failed",
            planId: null,
            importedFiles: [],
            replacedFiles: [],
            reason: result.reason,
          };
        }
        await recordGrabImportCompletion(
          deps.db,
          grab.id,
          null,
          result.importedFiles,
          opts.assertActive
        );
        await deps.events.append("import.completed", {
          correlationId: grab.correlation_id ?? undefined,
          resourceRef: grab.resource_ref,
          payload: {
            grabId: grab.id,
            importedFiles: result.importedFiles,
            linkedIssues: result.linkedIssues,
          },
        });
        return {
          status: "imported",
          planId: null,
          importedFiles: result.importedFiles,
          replacedFiles: [],
          reason: null,
        };
      },
    },
  });
  registry.register({
    declaration: getDomain("book"),
    resourceKinds: ["book-work", "book-edition"],
    ports: {
      prepared: async ({ grab, opts, importOutput, prepared, outputMapping }) => {
        const intendedFormat = normalizeBookFormat(bookFormatOf(grab));
        if (!intendedFormat) {
          await markGrabFailed(grab, "book grab has no intended format recorded");
          return {
            status: "failed",
            planId: null,
            importedFiles: [],
            replacedFiles: [],
            reason: "book grab has no intended format recorded",
          };
        }
        if (
          await deps.keepsExistingCopy?.(grab.resource_ref, intendedFormat, {
            id: grab.id,
            correlationId: grab.correlation_id,
            importPlanId: grab.import_plan_id,
          })
        ) {
          // the existing copy stays exactly as it is; nothing is placed or replaced
          const reason = `kept existing: the edition already has a ${intendedFormat} copy; nothing was placed`;
          await deps.events.append("import.existing_kept", {
            ...(grab.correlation_id ? { correlationId: grab.correlation_id } : {}),
            resourceRef: grab.resource_ref,
            payload: { grabId: grab.id, format: intendedFormat, reason },
          });
          if (prepared) await prepared.cleanup().catch(() => undefined);
          await markGrabFailed(grab, reason);
          return { status: "failed", planId: null, importedFiles: [], replacedFiles: [], reason };
        }
        const preserveSource = await isSeedingSource(grab);
        const result = await importBookGrabFiles(deps.db, {
          authorizeMetadata: async (trx) => {
            if (opts.jobId && !opts.assertActive) return null;
            await opts.assertActive?.(trx);
            const grant = (await deps.bookImportMetadataCapability?.(trx)) ?? null;
            await opts.assertActive?.(trx);
            return grant;
          },
          grabId: grab.id,
          jobId: opts.jobId,
          outputPath: importOutput,
          sourceRoot: prepared?.outputPath ?? outputMapping.root,
          resourceRef: grab.resource_ref,
          intendedFormat,
          libraryRoot: deps.libraryRoots.book ?? path.join(deps.libraryRoots.movie, "..", "books"),
          importPolicy: deps.importPolicy,
          preserveSource,
          authorizeWrite: deps.filesystemWriteCapability,
          ...(deps.verifyScopedTarget ? { verifyTarget: deps.verifyScopedTarget } : {}),
          ...(deps.verifyScopedImportResources
            ? { verifyImportResources: deps.verifyScopedImportResources }
            : {}),
          ...(deps.enqueueBookEnrichment ? { enqueueEnrichment: deps.enqueueBookEnrichment } : {}),
        });
        if (prepared) await prepared.cleanup().catch(() => undefined);
        // §5 — a named conflict is far more useful than "book import failed"; the specific code and its
        // remedy travel with the failure so Activity/Attention can explain what to actually do.
        const blocking = result.conflicts.find((c) => c.blocking);
        if (result.status !== "imported") {
          const detail = blocking
            ? `${blocking.code}: ${blocking.message} ${blocking.remediation}`
            : (result.reason ?? "book import failed");
          await markGrabFailed(grab, detail);
          return {
            status: "failed",
            planId: result.planId,
            importedFiles: [],
            replacedFiles: [],
            reason: detail,
          };
        }
        await recordGrabImportCompletion(
          deps.db,
          grab.id,
          result.planId,
          result.importedFiles,
          opts.assertActive
        );
        await deps.events.append("import.completed", {
          correlationId: grab.correlation_id ?? undefined,
          resourceRef: grab.resource_ref,
          payload: {
            grabId: grab.id,
            importedFiles: result.importedFiles,
            editionId: result.editionId,
            planId: result.planId,
            format: result.format,
            // non-blocking findings (e.g. sources disagreeing about metadata) travel with the success
            conflicts: result.conflicts.map((c) => c.code),
          },
        });
        return {
          status: "imported",
          planId: result.planId,
          importedFiles: result.importedFiles,
          replacedFiles: [],
          reason: null,
        };
      },
    },
  });
  registry.register({
    declaration: getDomain("movie"),
    resourceKinds: ["movie"],
    ports: {},
  });
  registry.register({
    declaration: getDomain("series"),
    resourceKinds: ["episode", "season", "seasons", "series"],
    ports: {},
  });
  registry.register({
    declaration: getDomain("adult"),
    resourceKinds: ["adult-movie", "adult-scene"],
    ports: {},
  });
  return registry;
}
function bookFormatOf(grab: {
  representation_slot: string | null;
  representation_slot_id: string | null;
  representation_slot_key: string | null;
}): string | null {
  return grab.representation_slot_key ?? grab.representation_slot ?? grab.representation_slot_id;
}
