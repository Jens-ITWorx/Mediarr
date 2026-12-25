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

  it("plans a reader library refresh only for book files and opted-in reader servers", () => {
    const books: PostImportContext = {
      importedFiles: ["/media/Comics/Saga/Saga 001.cbz", "/media/Comics/Saga/cover.jpg", "/media/Books/A/a.EPUB"],
      handoff: { tdarr: [], mediaServer: [] },
      integrations: [
        { id: "k1", kind: "kavita", libraryRefresh: true },
        { id: "k2", kind: "komga" },
        { id: "b1", kind: "booklore", libraryRefresh: true },
        { id: "p1", kind: "plex", libraryRefresh: true },
      ],
      partialMigration: false,
    };
    const plan = planPostImport(books, BUILT_IN_POST_PROCESSORS);
    const refresh = plan.steps.filter((step) => step.processor === "reader-library-refresh");
    expect(refresh).toEqual([
      { kind: "outbox", topic: "reader.library.refresh", processor: "reader-library-refresh",
        payload: { integrationId: "k1", paths: ["/media/Comics/Saga/Saga 001.cbz", "/media/Books/A/a.EPUB"] } },
      { kind: "outbox", topic: "reader.library.refresh", processor: "reader-library-refresh",
        payload: { integrationId: "b1", paths: ["/media/Comics/Saga/Saga 001.cbz", "/media/Books/A/a.EPUB"] } },
    ]);
    expect(planPostImport({ ...books, partialMigration: true }, BUILT_IN_POST_PROCESSORS).steps).toEqual([]);
    expect(planPostImport(context, BUILT_IN_POST_PROCESSORS).steps.some((step) => step.processor === "reader-library-refresh")).toBe(false);
  });

  it("hands Calibre its own ebook formats and nothing when only audiobooks were imported", () => {
    const books: PostImportContext = {
      importedFiles: ["/media/Books/A/a.epub", "/media/Books/A/a.docx", "/media/Books/A/cover.jpg", "/media/Audiobooks/B/b.m4b"],
      handoff: { tdarr: [], mediaServer: [] },
      integrations: [
        { id: "c1", kind: "calibre", libraryRefresh: true },
        { id: "c2", kind: "calibre" },
        { id: "k1", kind: "kavita", libraryRefresh: true },
      ],
      partialMigration: false,
    };
    const steps = planPostImport(books, BUILT_IN_POST_PROCESSORS).steps.filter((step) => step.processor === "reader-library-refresh");
    expect(steps).toEqual([
      { kind: "outbox", topic: "reader.library.refresh", processor: "reader-library-refresh",
        payload: { integrationId: "c1", paths: ["/media/Books/A/a.epub", "/media/Books/A/a.docx"] } },
      { kind: "outbox", topic: "reader.library.refresh", processor: "reader-library-refresh",
        payload: { integrationId: "k1", paths: ["/media/Books/A/a.epub"] } },
    ]);
    const audio = { ...books, importedFiles: ["/media/Audiobooks/B/b.m4b", "/media/Audiobooks/B/b.mp3"] };
    expect(planPostImport(audio, BUILT_IN_POST_PROCESSORS).steps.some((step) => step.processor === "reader-library-refresh")).toBe(false);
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
  it("asks every configured cross-seed daemon to search for the imported torrent only", () => {
    const hash = "A".repeat(40);
    const withCrossSeed = {
      ...context,
      integrations: [...context.integrations, { id: "c1", kind: "cross-seed" }],
    };
    const plan = planPostImport({ ...withCrossSeed, torrent: { infoHash: hash } }, BUILT_IN_POST_PROCESSORS);
    expect(plan.steps.filter((step) => step.processor === "cross-seed")).toEqual([
      {
        kind: "outbox",
        topic: "crossseed.notify",
        payload: { integrationId: "c1", infoHash: "a".repeat(40) },
        processor: "cross-seed",
      },
    ]);
    // usenet/other imports carry no torrent; an invalid hash is never forwarded
    for (const torrent of [undefined, null, { infoHash: "not-a-hash" }])
      expect(
        planPostImport(
          { ...withCrossSeed, ...(torrent === undefined ? {} : { torrent }) },
          BUILT_IN_POST_PROCESSORS
        ).steps
          .filter((step) => step.processor === "cross-seed")
      ).toEqual([]);
    // no cross-seed integration configured -> nothing planned
    expect(
      planPostImport({ ...context, torrent: { infoHash: hash } }, BUILT_IN_POST_PROCESSORS).steps
        .filter((step) => step.processor === "cross-seed")
    ).toEqual([]);
  });
});
