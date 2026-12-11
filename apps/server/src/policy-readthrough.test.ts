import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { CreatorRepository, type DownloadRequest, type DownloadResult, type ExtractorProvider } from "@mediarr/creator";
import type { FfprobeRunner } from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * M27 read-through: a REAL product decision (creator acquisition's representation → extractor format
 * selector) is driven by the ONE canonical policy service. Setting a { representation: "audio" } policy
 * on the creator entity changes what the acquisition actually asks the extractor for.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let capturedSelector = "";

const audioProbe: FfprobeRunner = async () => JSON.stringify({ format: { format_name: "webm", duration: "600" }, streams: [{ codec_type: "audio", codec_name: "opus" }] });

const recordingExtractor: ExtractorProvider = {
  key: "youtube",
  capabilities: async () => ({ reachable: true, version: "test", supportsFlatPlaylist: true, supportsFormatSelection: true, supportsSubtitles: true, supportsSponsorBlock: true }),
  listSource: async () => [],
  probe: async () => { throw new Error("nu"); },
  download: async (req: DownloadRequest): Promise<DownloadResult> => {
    capturedSelector = req.formatSelector; // the decision under test
    const media = path.join(req.stagingDir, "vid1.opus");
    writeFileSync(media, Buffer.from("audio"));
    return { mediaFile: media, sidecars: [], selectedFormatId: "audio", extractorVersion: "test" };
  },
};

async function waitJob(jobId: string): Promise<string> {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const row = await dbCtx.handle.db.selectFrom("jobs").select(["status"]).where("id", "=", jobId).executeTakeFirst();
    if (row && (row.status === "succeeded" || row.status === "failed")) return row.status;
    await new Promise((r) => setTimeout(r, 40));
  }
  return "timeout";
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-pol-rt-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp, appConfig: { allowPrivateHosts: [] }, creatorExtractor: recordingExtractor, ffprobeRunner: audioProbe });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  await runtime.start();
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("creator acquisition consumes effective policy", () => {
  it("an { representation: audio } policy on the entity makes acquisition request audio-only from the extractor", async () => {
    const repo = new CreatorRepository(dbCtx.handle.db);
    const creatorId = await repo.findOrCreateCreator({ providerChannelId: "UCpol", name: "Policy Creator" });
    const mediaId = (await repo.upsertMedia({ providerMediaId: "vid1", creatorIdentityId: creatorId, title: "Vid", url: "https://youtube.com/watch?v=vid1", contentKind: "video" })).id;

    // set the effective policy through the ONE service, then run the real acquisition decision
    await runtime.policy.effectiveFor({ domain: "creator", entityId: mediaId }); // no-op read
    await runtime.policy.setFields({ scopeType: "entity", scopeId: mediaId }, { representation: "audio" });

    const jobId = await runtime.engine.enqueue("creator.acquire", { mediaId }, { idempotencyKey: `pol-rt:${mediaId}` });
    expect(await waitJob(jobId)).toBe("succeeded");
    expect(capturedSelector).toContain("bestaudio"); // the audio representation → audio-only selector
    expect(capturedSelector).not.toContain("bestvideo");
  });
});
