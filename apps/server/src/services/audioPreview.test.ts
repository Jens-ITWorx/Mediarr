import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, lstat, link, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository, FileAssetRepository } from "@mediarr/domain";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { PodcastRepository, parsePodcastFeed } from "@mediarr/podcasts";
import { OwnershipGraph, statIdentity, type RegisteredRoot } from "@mediarr/storage";
import { loadConfig } from "@mediarr/config";
import { ResourceGovernor } from "@mediarr/jobs";
import { createRuntime } from "./runtime.js";
import { buildApp } from "../app.js";
import {
  renderAudioPreview,
  audioPreviewCommand,
  audioPreviewWav,
  nativeAudioPreview,
  type AudioPreviewTarget,
  type AudioPreviewRunner,
} from "./audioPreview.js";
import * as Preview from "./audioPreview.js";

let ctx: TestDbContext | undefined, directory: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await ctx?.cleanup();
  ctx = undefined;
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});
const pcm = Buffer.alloc(48000 * 4);
function wave(seconds: number) {
  const data = Buffer.alloc(8000 * 2 * seconds),
    head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(data.length + 36, 4);
  head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(8000, 24);
  head.writeUInt32LE(16000, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}
async function fixture() {
  ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  directory = await mkdtemp(path.join(os.tmpdir(), "mediarr-audio-preview-"));
  const audioRoot = path.join(directory, "audiobooks"),
    podcastRoot = path.join(directory, "podcasts");
  await mkdir(audioRoot);
  await mkdir(podcastRoot);
  const file = path.join(audioRoot, "book.wav"),
    podcastFile = path.join(podcastRoot, "episode.wav");
  await writeFile(file, wave(40));
  await writeFile(podcastFile, wave(40));
  const assets = new FileAssetRepository(db),
    asset = await assets.upsertByPath({ path: file, ...(await statIdentity(file)) }),
    podcastAsset = await assets.upsertByPath({
      path: podcastFile,
      ...(await statIdentity(podcastFile)),
    });
  await new OwnershipGraph(db).ingestLibraryFile(asset.id, file);
  await new OwnershipGraph(db).ingestLibraryFile(podcastAsset.id, podcastFile);
  for (const item of [asset, podcastAsset]) {
    const stat = await lstat(item.path, { bigint: true });
    await db
      .updateTable("file_assets")
      .set({
        media_info: JSON.stringify({
          durationSeconds: 40,
          sourceIdentity: {
            deviceId: String(stat.dev),
            inode: String(stat.ino),
            sizeBytes: Number(stat.size),
            mtimeNs: String(stat.mtimeNs),
            ctimeNs: String(stat.ctimeNs),
          },
        }),
      })
      .where("id", "=", item.id)
      .execute();
  }
  const books = new BookRepository(db),
    author = await books.createAuthor({ name: "Author" }),
    work = await books.addWork(author, { title: "Book" });
  const audiobooks = new AudiobookRepository(db),
    editionId = await audiobooks.createEdition({ workIdentityId: work, totalDurationSeconds: 40 });
  const representationId = await audiobooks.createRepresentation({
    editionIdentityId: editionId,
    kind: "single-file",
    source: "acquired",
    isDefault: true,
  });
  await audiobooks.addPart({
    representationId,
    part: 1,
    status: "present",
    fileAssetId: asset.id,
    durationSeconds: 40,
  });
  await audiobooks.setRepresentationStatus(representationId, "filled", {
    partCount: 1,
    totalDurationSeconds: 40,
  });
  const podcasts = new PodcastRepository(db),
    feed = parsePodcastFeed(
      "<rss><channel><title>Show</title><item><guid>fixture-episode</guid><title>Episode</title></item></channel></rss>"
    );
  const showId = await podcasts.createShow({
      feedUrl: "https://example.invalid/feed",
      meta: feed.show,
    }),
    episodeId = await podcasts.upsertEpisode(showId, feed.episodes[0]!);
  await podcasts.linkEpisodeFile(episodeId, podcastAsset.id);
  const roots: RegisteredRoot[] = [
    { id: "audio", path: audioRoot, kind: "library", domain: "audiobook", writable: true },
    { id: "podcasts", path: podcastRoot, kind: "library", domain: "podcast", writable: true },
  ];
  const runtime = { workbench: { roots: () => roots }, governor: new ResourceGovernor(db) };
  const target: AudioPreviewTarget = { kind: "audiobook", editionId, representationId },
    podcastTarget: AudioPreviewTarget = { kind: "podcast", showId, episodeId };
  return {
    db,
    file,
    podcastFile,
    asset,
    podcastAsset,
    roots,
    runtime,
    target,
    podcastTarget,
    audioRoot,
    podcastRoot,
  };
}
it("produces finite bounded PCM WAV and locks decoder formats/protocols rather than forwarding original bytes", () => {
  const wav = audioPreviewWav(pcm);
  expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
  expect(wav.readUInt32LE(40)).toBe(pcm.length);
  expect(wav.readUInt32LE(24)).toBe(48000);
  expect(() => audioPreviewWav(Buffer.alloc(48000 * 4 * 30 + 4))).toThrow(/sample budget/);
  const command = audioPreviewCommand("/proc/fixture/fd/7", "file", "mov");
  expect(command).toContain("-enable_drefs");
  expect(command[command.indexOf("-enable_drefs") + 1]).toBe("0");
  expect(command[command.indexOf("-format_whitelist") + 1]).toBe("mov");
  expect(command[command.indexOf("-protocol_whitelist") + 1]).toBe("file,pipe");
  expect(command).not.toContain("concat");
  expect(command[command.indexOf("-t") + 1]).toBe("30");
});
it("proves both canonical local owners, ownership and current stat before returning a preview, without writes", async () => {
  const f = await fixture(),
    original = await readFile(f.file),
    runner = vi.fn<AudioPreviewRunner>(async (_source, format) => {
      expect(format).toBe("wav");
      return pcm;
    });
  for (const target of [f.target, f.podcastTarget])
    expect(
      await renderAudioPreview(
        f.db,
        f.runtime,
        target,
        async () => ({ key: "scope" }),
        new AbortController().signal,
        runner
      )
    ).toMatchObject({ durationSeconds: 1, sourceDurationSeconds: 40 });
  expect(runner).toHaveBeenCalledTimes(2);
  expect(await readFile(f.file)).toEqual(original);
  expect(await f.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
  expect(await f.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
  const privateRoot = path.join(directory!, "adult");
  await mkdir(privateRoot);
  const alias = path.join(privateRoot, "private.wav");
  await link(f.file, alias);
  await new FileAssetRepository(f.db).upsertByPath({ path: alias, ...(await statIdentity(alias)) });
  f.roots.push({
    id: "adult",
    path: privateRoot,
    kind: "library",
    domain: "adult",
    writable: false,
  });
  await expect(
    renderAudioPreview(
      f.db,
      f.runtime,
      f.target,
      async () => ({ key: "scope" }),
      new AbortController().signal,
      runner
    )
  ).rejects.toThrow(/private library alias/);
  expect(runner).toHaveBeenCalledTimes(2);
  await f.db
    .updateTable("ownership_claims")
    .set({ active: 0 })
    .where("owner_ref", "=", f.asset.id)
    .execute();
  await expect(
    renderAudioPreview(
      f.db,
      f.runtime,
      f.target,
      async () => ({ key: "scope" }),
      new AbortController().signal,
      runner
    )
  ).rejects.toThrow(/ownership/);
  expect(runner).toHaveBeenCalledTimes(2);
});
it("refuses saturated admission, concurrent decoder, abort, path/owner drift and stale final authority and always releases capacity", async () => {
  const f = await fixture(),
    controller = new AbortController();
  let started: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const pending = renderAudioPreview(
    f.db,
    f.runtime,
    f.target,
    async () => ({ key: "scope" }),
    controller.signal,
    async (_source, _format, signal) =>
      new Promise<Buffer>((_resolve, reject) => {
        started();
        signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
      })
  );
  await entered;
  await expect(
    renderAudioPreview(
      f.db,
      f.runtime,
      f.target,
      async () => ({ key: "scope" }),
      new AbortController().signal,
      async () => pcm
    )
  ).rejects.toThrow(/Another audio preview/);
  controller.abort();
  await expect(pending).rejects.toThrow(/cancelled/);
  const admission = vi.spyOn(f.runtime.governor, "admit").mockResolvedValueOnce({
    admit: false,
    reason: "busy",
    profile: { workload: "interactive", resourceClass: "cpu", keys: [] },
  });
  const denied = vi.fn<AudioPreviewRunner>(async () => pcm);
  await expect(
    renderAudioPreview(
      f.db,
      f.runtime,
      f.target,
      async () => ({ key: "scope" }),
      new AbortController().signal,
      denied
    )
  ).rejects.toThrow(/resource capacity/);
  expect(denied).not.toHaveBeenCalled();
  admission.mockRestore();
  let reads = 0;
  await expect(
    renderAudioPreview(
      f.db,
      f.runtime,
      f.target,
      async () => ({ key: ++reads === 1 ? "scope" : "revoked" }),
      new AbortController().signal,
      async () => pcm
    )
  ).rejects.toThrow(/authority changed/);
  await expect(
    renderAudioPreview(
      f.db,
      f.runtime,
      f.target,
      async () => ({ key: "scope" }),
      new AbortController().signal,
      async () => {
        await f.db
          .updateTable("audiobook_parts")
          .set({ file_asset_id: f.podcastAsset.id })
          .where(
            "representation_id",
            "=",
            f.target.kind === "audiobook" ? f.target.representationId : ""
          )
          .execute();
        return pcm;
      }
    )
  ).rejects.toThrow(/attachment changed/);
  await f.db
    .updateTable("audiobook_parts")
    .set({ file_asset_id: f.asset.id })
    .where("file_asset_id", "=", f.podcastAsset.id)
    .execute();
  await expect(
    renderAudioPreview(
      f.db,
      f.runtime,
      f.target,
      async () => ({ key: "scope" }),
      new AbortController().signal,
      async () => {
        await writeFile(f.file, wave(2));
        return pcm;
      }
    )
  ).rejects.toThrow(/source.*changed/i);
  await writeFile(f.file, "#EXTM3U\nhttp://127.0.0.1:1/remote-secret\n");
  await new FileAssetRepository(f.db).upsertByPath({
    path: f.file,
    ...(await statIdentity(f.file)),
  });
  await new OwnershipGraph(f.db).ingestLibraryFile(f.asset.id, f.file);
  const neverDecode = vi.fn<AudioPreviewRunner>(async () => pcm);
  await expect(
    renderAudioPreview(
      f.db,
      f.runtime,
      f.target,
      async () => ({ key: "scope" }),
      new AbortController().signal,
      neverDecode
    )
  ).rejects.toThrow(/supported standalone audio container/);
  expect(neverDecode).not.toHaveBeenCalled();
});
it("actual admin APIs remain Observe-readable and private, reject ranges/forged owners and reprove revoked sessions", async () => {
  const f = await fixture(),
    config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_LOG_LEVEL: "error",
      MEDIARR_DATA_DIR: path.join(directory!, "app-data"),
      MEDIARR_AUDIOBOOK_ROOT: f.audioRoot,
      MEDIARR_PODCAST_ROOT: f.podcastRoot,
    });
  const runtime = createRuntime(f.db, { dataDir: config.dataDir, appConfig: config });
  const app = await buildApp({ config, dbHandle: ctx!.handle, runtime });
  const original = Preview.renderAudioPreview,
    preview = vi
      .spyOn(Preview, "renderAudioPreview")
      .mockImplementation((db, rt, target, scope, signal) =>
        original(db, rt, target, scope, signal, async () => pcm)
      );
  try {
    await app.ready();
    const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "disposable-preview-password" },
      }),
      headers = {
        cookie: `mediarr_session=${setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`,
      };
    await runtime.mode.setObserve(true);
    const audio = `/api/v1/audiobooks/${f.target.kind === "audiobook" ? f.target.editionId : ""}/representations/${f.target.kind === "audiobook" ? f.target.representationId : ""}/audio-preview`,
      podcast = `/api/v1/podcasts/${f.podcastTarget.kind === "podcast" ? f.podcastTarget.showId : ""}/episodes/${f.podcastTarget.kind === "podcast" ? f.podcastTarget.episodeId : ""}/audio-preview`;
    for (const url of [audio, podcast]) {
      const result = await app.inject({
        url,
        headers: { ...headers, "accept-encoding": "br,gzip" },
      });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.headers["content-type"]).toBe("audio/wav");
      expect(result.headers["content-encoding"]).toBeUndefined();
      expect(Number(result.headers["content-length"])).toBe(result.rawPayload.length);
      expect(result.headers["cache-control"]).toContain("no-store");
      expect(result.headers["x-mediarr-preview-duration"]).toBe("1");
      expect(result.headers["x-mediarr-source-duration"]).toBe("40");
      expect(result.rawPayload.toString("ascii", 0, 4)).toBe("RIFF");
    }
    expect(
      (await app.inject({ url: audio, headers: { ...headers, range: "bytes=0-" } })).statusCode
    ).toBe(416);
    expect((await app.inject({ url: `${audio}?path=/private/file`, headers })).statusCode).toBe(
      400
    );
    expect(
      (
        await app.inject({
          url: podcast.replace(
            f.podcastTarget.kind === "podcast" ? f.podcastTarget.showId : "",
            randomUUID()
          ),
          headers,
        })
      ).statusCode
    ).toBe(404);
    const calls = preview.mock.calls.length;
    expect((await app.inject({ method: "HEAD", url: audio, headers })).statusCode).toBe(404);
    expect(preview.mock.calls.length).toBe(calls);
    preview.mockImplementationOnce((db, rt, target, scope, signal) =>
      original(db, rt, target, scope, signal, async () => {
        await db.updateTable("users").set({ disabled_at: new Date().toISOString() }).execute();
        return pcm;
      })
    );
    expect((await app.inject({ url: audio, headers })).statusCode).toBe(403);
  } finally {
    preview.mockRestore();
    await app.close();
  }
});
it.runIf(process.env.MEDIARR_AUDIO_PREVIEW_ACCEPTANCE === "1" && process.platform === "linux")(
  "decodes exactly the first30s of a real 40s file through the bound descriptor",
  async () => {
    const f = await fixture(),
      original = await readFile(f.file),
      result = await renderAudioPreview(
        f.db,
        f.runtime,
        f.target,
        async () => ({ key: "scope" }),
        new AbortController().signal,
        nativeAudioPreview
      );
    expect(result.durationSeconds).toBe(30);
    expect(result.body.readUInt32LE(40)).toBe(48000 * 4 * 30);
    expect(result.sourceDurationSeconds).toBe(40);
    expect(await readFile(f.file)).toEqual(original);
  }
);
