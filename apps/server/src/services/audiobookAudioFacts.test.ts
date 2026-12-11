import { mkdtemp, writeFile, lstat, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository, FileAssetRepository } from "@mediarr/domain";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { OwnershipGraph, statIdentity, type RegisteredRoot } from "@mediarr/storage";
import { loadConfig } from "@mediarr/config";
import { analyzeCurrentMediaAsset } from "./mediaAnalysisEvidence.js";
import {
  audiobookAudioFacts,
  readAudiobookAudioWarningPolicy,
  saveAudiobookAudioWarningPolicy,
} from "./audiobookAudioFacts.js";
import * as AudioFacts from "./audiobookAudioFacts.js";
import { createRuntime } from "./runtime.js";
import { buildApp } from "../app.js";
let ctx: TestDbContext | undefined;
let directory: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await ctx?.cleanup();
  ctx = undefined;
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});
async function fixture(
  streams = [{ codec_type: "audio", codec_name: "aac", channels: 1, bit_rate: "63999" }]
) {
  directory = await mkdtemp(path.join(os.tmpdir(), "mediarr-audio-facts-"));
  ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const books = new BookRepository(db);
  const author = await books.createAuthor({ name: "Author" });
  const work = await books.addWork(author, { title: "Book" });
  const repo = new AudiobookRepository(db);
  const edition = await repo.createEdition({ workIdentityId: work });
  const representation = await repo.createRepresentation({
    editionIdentityId: edition,
    kind: "single-file",
    source: "acquired",
    isDefault: true,
  });
  const file = path.join(directory, "book.m4b");
  await writeFile(file, "fixture-only audio bytes");
  const identity = await statIdentity(file);
  const asset = await new FileAssetRepository(db).upsertByPath({ path: file, ...identity });
  await new OwnershipGraph(db).ingestLibraryFile(asset.id, file, identity);
  await repo.addPart({
    representationId: representation,
    part: 1,
    status: "present",
    fileAssetId: asset.id,
  });
  await repo.setRepresentationStatus(representation, "filled", { partCount: 1 });
  const controller = new AbortController();
  await analyzeCurrentMediaAsset(
    db,
    asset,
    { signal: controller.signal, assertActive: async () => undefined },
    async () =>
      JSON.stringify({ format: { format_name: "mov,mp4,m4a", bit_rate: "999999" }, streams })
  );
  const roots: RegisteredRoot[] = [
    { id: "audio-root", kind: "library", domain: "audiobook", path: directory, writable: true },
  ];
  const representations = [{ key: representation, detail: { partCount: 1 } }];
  return { db, repo, edition, representation, file, asset, roots, representations };
}
it("projects measured stream codec/rate/channels and configured strict floor without borrowing container bitrate", async () => {
  const f = await fixture();
  const before = await lstat(f.file);
  expect(
    (await audiobookAudioFacts(f.db, f.edition, f.representations, () => f.roots)).get(
      f.representation
    )
  ).toEqual({
    status: "complete",
    codecs: ["aac"],
    channels: [1],
    bitrateKbps: { min: 63.999, max: 63.999 },
    measuredParts: 1,
    totalParts: 1,
    belowFloorParts: 1,
    warning: "below_configured_floor",
    minimumBitrateKbps: 64,
  });
  expect((await lstat(f.file)).mtimeMs).toBe(before.mtimeMs);
  const policy = await readAudiobookAudioWarningPolicy(f.db);
  await saveAudiobookAudioWarningPolicy(
    f.db,
    { minimumBitrateKbps: 0, expectedRevision: policy.revision },
    async () => undefined
  );
  expect(
    (await audiobookAudioFacts(f.db, f.edition, f.representations, () => f.roots)).get(
      f.representation
    )?.warning
  ).toBeNull();
  await expect(
    saveAudiobookAudioWarningPolicy(
      f.db,
      { minimumBitrateKbps: 64, expectedRevision: policy.revision },
      async () => undefined
    )
  ).rejects.toThrow(/changed/);
});
it("keeps lossless outside low-bitrate warnings and treats missing per-stream values as partial", async () => {
  const f = await fixture([
    { codec_type: "audio", codec_name: "flac", channels: 2, bit_rate: "1000" },
    { codec_type: "audio", codec_name: "aac", channels: 1, bit_rate: "N/A" },
  ]);
  expect(
    (await audiobookAudioFacts(f.db, f.edition, f.representations, () => f.roots)).get(
      f.representation
    )
  ).toMatchObject({
    status: "partial",
    codecs: ["aac", "flac"],
    channels: [1, 2],
    bitrateKbps: { min: 1, max: 1 },
    belowFloorParts: 0,
    warning: null,
  });
});
it("rejects stale bytes, missing ownership and private aliases instead of certifying saved analysis", async () => {
  const f = await fixture();
  expect(
    (
      await audiobookAudioFacts(f.db, f.edition, f.representations, () => [
        ...f.roots,
        {
          id: "library:adult",
          kind: "library",
          domain: "adult",
          path: directory!,
          writable: false,
        },
      ])
    ).get(f.representation)?.status
  ).toBe("unknown");
  await f.db
    .updateTable("ownership_claims")
    .set({ active: 0 })
    .where("owner_ref", "=", f.asset.id)
    .execute();
  expect(
    (await audiobookAudioFacts(f.db, f.edition, f.representations, () => f.roots)).get(
      f.representation
    )?.status
  ).toBe("unknown");
  await new OwnershipGraph(f.db).ingestLibraryFile(f.asset.id, f.file);
  await writeFile(f.file, "new audio bytes");
  expect(
    (await audiobookAudioFacts(f.db, f.edition, f.representations, () => f.roots)).get(
      f.representation
    )?.status
  ).toBe("unknown");
});
it("serves actual representation facts and enforces configuration session/mode/CAS plus final read authority", async () => {
  const f = await fixture();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_DATA_DIR: path.join(directory!, "app-data"),
    MEDIARR_AUDIOBOOK_ROOT: directory!,
  });
  const probe = JSON.stringify({
    format: { format_name: "mov,mp4,m4a", bit_rate: "999999" },
    streams: [{ codec_type: "audio", codec_name: "aac", channels: 1, bit_rate: "64000" }],
  });
  const runner = vi.fn(async () => probe);
  const runtime = createRuntime(f.db, {
    dataDir: config.dataDir,
    appConfig: config,
    pollMs: 10,
    ffprobeRunner: runner,
  });
  await runtime.mode.setObserve(false);
  runtime.governor.setExternalPressure(null);
  const app = await buildApp({ config, dbHandle: ctx!.handle, runtime });
  try {
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "disposable-audio-policy-password" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
    const url = `/api/v1/audiobooks/${f.edition}/representations`;
    const policyUrl = "/api/v1/audiobooks/audio-warning-policy";
    const result = await app.inject({ method: "GET", url, headers: { cookie } });
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json().representations[0].detail.audioFacts).toMatchObject({
      codecs: ["aac"],
      warning: "below_configured_floor",
    });
    const policy = await app.inject({ method: "GET", url: policyUrl, headers: { cookie } });
    expect(policy.statusCode).toBe(200);
    const update = await app.inject({
      method: "PUT",
      url: policyUrl,
      headers: { cookie },
      payload: { minimumBitrateKbps: 0, expectedRevision: policy.json().revision },
    });
    expect(update.statusCode, update.body).toBe(200);
    const analysisUrl = `/api/v1/audiobooks/${f.edition}/audio-analysis`;
    expect(
      (
        await app.inject({
          method: "POST",
          url: analysisUrl,
          headers: { cookie },
          payload: { paths: [f.file] },
        })
      ).statusCode
    ).toBe(400);
    await f.db
      .updateTable("file_assets")
      .set({
        media_info: JSON.stringify({
          audio: [{ codec: "aac", channels: 1, language: null }],
          bitrate: 999999,
        }),
      })
      .where("id", "=", f.asset.id)
      .execute();
    const queued = await app.inject({
      method: "POST",
      url: analysisUrl,
      headers: { cookie },
      payload: {},
    });
    expect(queued.statusCode, queued.body).toBe(202);
    expect(
      (
        await app.inject({ method: "POST", url: analysisUrl, headers: { cookie }, payload: {} })
      ).json().jobId
    ).toBe(queued.json().jobId);
    const registered = await runtime.engine.get(queued.json().jobId);
    expect(registered?.actor_user_id).toBe(setup.json().user.id);
    expect(JSON.parse(registered!.payload)).toEqual({ editionId: f.edition });
    await runtime.engine.start();
    try {
      await expect
        .poll(async () => (await runtime.engine.get(queued.json().jobId))?.status, {
          timeout: 10000,
          interval: 20,
        })
        .toBe("succeeded");
      expect(runner).toHaveBeenCalledTimes(1);
      expect(JSON.parse((await runtime.engine.get(queued.json().jobId))!.result!)).toEqual({
        analyzed: 1,
        skipped: 0,
        total: 1,
      });
    } finally {
      await runtime.engine.stop();
    }
    expect(
      (await app.inject({ method: "GET", url, headers: { cookie } })).json().representations[0]
        .detail.audioFacts
    ).toMatchObject({ status: "complete", bitrateKbps: { min: 64, max: 64 } });
    const beforeDenied = (
      await f.db
        .selectFrom("file_assets")
        .select("media_info")
        .where("id", "=", f.asset.id)
        .executeTakeFirstOrThrow()
    ).media_info;
    const held = await app.inject({
      method: "POST",
      url: analysisUrl,
      headers: { cookie },
      payload: {},
    });
    runner.mockImplementationOnce(async () => {
      await runtime.mode.setObserve(true);
      return probe;
    });
    await runtime.engine.start();
    try {
      await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(2), { timeout: 5000 });
      await vi.waitFor(
        async () => expect((await runtime.engine.get(held.json().jobId))?.status).toBe("queued"),
        { timeout: 5000 }
      );
      expect(
        (
          await f.db
            .selectFrom("file_assets")
            .select("media_info")
            .where("id", "=", f.asset.id)
            .executeTakeFirstOrThrow()
        ).media_info
      ).toBe(beforeDenied);
      expect(
        await f.db.selectFrom("media_analysis_failures").select("file_asset_id").execute()
      ).toEqual([]);
    } finally {
      await runtime.engine.stop();
    }
    await runtime.engine.requestCancel(held.json().jobId);
    await runtime.mode.setObserve(false);
    const revokedJob = await app.inject({
      method: "POST",
      url: analysisUrl,
      headers: { cookie },
      payload: {},
    });
    await f.db
      .updateTable("users")
      .set({ disabled_at: new Date().toISOString() })
      .where("id", "=", setup.json().user.id)
      .execute();
    await runtime.engine.start();
    try {
      await vi.waitFor(
        async () =>
          expect((await runtime.engine.get(revokedJob.json().jobId))?.error).toContain(
            "administrator"
          ),
        { timeout: 5000 }
      );
      expect(runner).toHaveBeenCalledTimes(2);
      expect(
        (
          await f.db
            .selectFrom("file_assets")
            .select("media_info")
            .where("id", "=", f.asset.id)
            .executeTakeFirstOrThrow()
        ).media_info
      ).toBe(beforeDenied);
    } finally {
      await runtime.engine.stop();
    }
    await f.db
      .updateTable("users")
      .set({ disabled_at: null })
      .where("id", "=", setup.json().user.id)
      .execute();
    expect(
      (
        await app.inject({
          method: "PUT",
          url: policyUrl,
          headers: { cookie },
          payload: { minimumBitrateKbps: 128, expectedRevision: policy.json().revision },
        })
      ).statusCode
    ).toBe(409);
    await runtime.mode.setObserve(true);
    expect([403, 503]).toContain(
      (
        await app.inject({
          method: "PUT",
          url: policyUrl,
          headers: { cookie },
          payload: { minimumBitrateKbps: 128, expectedRevision: update.json().revision },
        })
      ).statusCode
    );
    await runtime.mode.setObserve(false);
    const original = AudioFacts.audiobookAudioFacts;
    const revoke = vi
      .spyOn(AudioFacts, "audiobookAudioFacts")
      .mockImplementationOnce(async (...args) => {
        const facts = await original(...args);
        await f.db
          .updateTable("users")
          .set({ disabled_at: new Date().toISOString() })
          .where("id", "=", setup.json().user.id)
          .execute();
        return facts;
      });
    try {
      const denied = await app.inject({ method: "GET", url, headers: { cookie } });
      expect(denied.statusCode, denied.body).toBe(403);
      expect(denied.json().representations).toBeUndefined();
    } finally {
      revoke.mockRestore();
    }
  } finally {
    await runtime.engine.stop();
    await app.close();
  }
});
