import { describe, expect, it } from "vitest";
import {
  BUILT_IN_POST_PROCESSORS,
  planPostImport,
  type PostImportContext,
  type PostProcessor,
} from "./post-processor.js";

/** Master TODO 209 — post-processors plan durable steps and fail in isolation. */
const context: PostImportContext = {
  importedFiles: ["/media/Films/A/a.mkv", "/media/Films/A/a.en.srt"],
  handoff: { tdarr: ["/media/Films/A/a.mkv"], mediaServer: ["/media/Films/A"] },
  integrations: [
    { id: "t1", kind: "tdarr" },
    { id: "p1", kind: "plex" },
    { id: "j1", kind: "jellyfin" },
    { id: "s1", kind: "sonarr" },
  ],
  partialMigration: false,
};

describe("post-processors", () => {
  it("plans analysis, the Tdarr scan and every media-server refresh", () => {
    const plan = planPostImport(context, BUILT_IN_POST_PROCESSORS);
    expect(plan.failed).toEqual([]);
    expect(plan.steps.map((step) => step.processor)).toEqual([
      "media-truth",
      "tdarr-scan",
      "media-server-refresh",
      "media-server-refresh",
    ]);
    expect(plan.steps[0]).toMatchObject({ kind: "job", type: "media.analyze", priority: -10 });
    expect(plan.steps[1]).toMatchObject({
      kind: "outbox",
      topic: "tdarr.scan",
      payload: { integrationId: "t1", paths: ["/media/Films/A/a.mkv"] },
    });
  });

  it("skips analysis during a partial cutover and handoffs without current paths", () => {
    const plan = planPostImport(
      { ...context, partialMigration: true, handoff: { tdarr: [], mediaServer: [] } },
      BUILT_IN_POST_PROCESSORS
    );
    expect(plan.steps).toEqual([]);
  });

  it("contains a processor that throws", () => {
    const broken: PostProcessor = {
      key: "broken",
      displayName: "Broken",
      plan: () => {
        throw new Error("boom");
      },
    };
    const plan = planPostImport(context, [broken, ...BUILT_IN_POST_PROCESSORS]);
    expect(plan.failed).toEqual([{ processor: "broken", error: "boom" }]);
    expect(plan.steps).toHaveLength(4);
  });
});
