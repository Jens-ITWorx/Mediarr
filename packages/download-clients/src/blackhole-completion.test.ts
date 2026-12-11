import { mkdtempSync, rmSync } from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mintTestCapability } from "@mediarr/effects/testing";
import { BlackholeAdapter } from "./blackhole.js";
import { torrentPayloadName } from "./infohash.js";
import type { ClientConfig } from "./types.js";

/**
 * The blackhole transport's ONLY observable identity is the payload name. Before this suite
 * existed, add() returned an infohash while getJobs() invented `blackhole:<entry>` ids — two
 * namespaces that never intersected, so no blackhole grab could ever be seen completing and the
 * poller failed every one of them after its missing-job grace. These tests pin the id round-trip:
 * add → (queued while unconsumed) → payload appears → completed under the SAME external id.
 */

let tmp: string;
let config: ClientConfig;
const adapter = new BlackholeAdapter();

// Minimal but structurally valid single-file torrent: top-level dict with an info dict carrying
// name/piece length/pieces. The clean-room bencode reader only needs correct framing.
const TORRENT = Buffer.from(
  "d4:infod6:lengthi1024e4:name14:My.Movie.2160p12:piece lengthi16384e6:pieces20:aaaaaaaaaaaaaaaaaaaaee",
  "latin1"
);

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-blackhole-"));
  const watchDir = path.join(tmp, "watch");
  const outputDir = path.join(tmp, "output");
  await fsp.mkdir(watchDir, { recursive: true });
  await fsp.mkdir(outputDir, { recursive: true });
  config = {
    id: "bh",
    name: "Blackhole",
    kind: "blackhole",
    host: null,
    port: null,
    useSsl: false,
    urlBase: null,
    username: null,
    password: null,
    apiKey: null,
    category: null,
    settings: { watchDir, outputDir },
  };
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("blackhole completion identity", () => {
  it("extracts the payload name a client will materialize", () => {
    expect(torrentPayloadName(TORRENT)).toBe("My.Movie.2160p");
    expect(torrentPayloadName(Buffer.from("not a torrent"))).toBeNull();
  });

  it("round-trips one external id from add() through queued to completed", async () => {
    const added = await adapter.add(
      await mintTestCapability("ACQUISITION", "test.blackhole"),
      config,
      {
        fileContent: TORRENT,
        fileName: "Some.Renamed.File.torrent",
        releaseTitle: "My Movie 2160p",
      }
    );
    // Identity is the torrent's internal payload name, NOT the dropped file's name.
    expect(added.externalId).toBe("blackhole:My.Movie.2160p");

    // Phase 1 — the watcher has not consumed the drop yet: queued under the SAME id.
    let jobs = await adapter.getJobs(config);
    let job = jobs.find((j) => j.externalId === added.externalId);
    expect(job?.state).toBe("queued");

    // Phase 2 — watcher consumed the drop; download runs invisibly elsewhere.
    await fsp.rm(path.join(String(config.settings["watchDir"]), "Some.Renamed.File.torrent"));
    jobs = await adapter.getJobs(config);
    expect(jobs.find((j) => j.externalId === added.externalId)).toBeUndefined();

    // Phase 3 — the payload materializes: completed under the SAME id, with its content path.
    const payloadDir = path.join(String(config.settings["outputDir"]), "My.Movie.2160p");
    await fsp.mkdir(payloadDir, { recursive: true });
    await fsp.writeFile(path.join(payloadDir, "movie.mkv"), "initial");
    jobs = await adapter.getJobs(config);
    job = jobs.find((j) => j.externalId === added.externalId);
    expect(job).toMatchObject({ state: "downloading", busy: true, contentPath: null });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 60_000);
      // A fresh adapter proves completion from persistent filesystem evidence after settling.
      job = (await new BlackholeAdapter().getJobs(config)).find((j) => j.externalId === added.externalId);
      expect(job).toMatchObject({ state: "completed", contentPath: payloadDir, sizeBytes: 7 });
    } finally { vi.useRealTimers(); }
  });

  it("declares the invisible mid-download phase so the poller holds instead of failing", () => {
    expect(adapter.capabilities.reportsInFlightJobs).toBe(false);
  });

  it("holds nested writes and symlinks, even when the top-level directory is old", async () => {
    const output = String(config.settings["outputDir"]);
    const folder = path.join(output, "nested");
    await fsp.mkdir(path.join(folder, "CD1"), { recursive: true });
    await fsp.writeFile(path.join(folder, "CD1", "01.flac"), "partial");
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(folder, old, old);
    expect((await adapter.getJobs(config)).find((job) => job.name === "nested")).toMatchObject({ state: "downloading", contentPath: null });
    await fsp.symlink(folder, path.join(output, "linked"), process.platform === "win32" ? "junction" : "dir");
    expect((await adapter.getJobs(config)).find((job) => job.name === "linked")).toMatchObject({ state: "downloading", contentPath: null });
    expect(adapter.capabilitiesFor({ ...config, settings: { ...config.settings, protocol: "usenet" } }).protocol).toBe("usenet");
    expect(adapter.capabilitiesFor(config).protocol).toBe("torrent");
  });

  it("falls back to the stripped dropped basename for non-torrent payloads", async () => {
    const added = await adapter.add(
      await mintTestCapability("ACQUISITION", "test.blackhole"),
      config,
      {
        fileContent: Buffer.from("<nzb/>"),
        fileName: "Some.Show.S01E01.nzb",
      }
    );
    expect(added.externalId).toBe("blackhole:Some.Show.S01E01");
    const jobs = await adapter.getJobs(config);
    expect(jobs.find((j) => j.externalId === "blackhole:Some.Show.S01E01")?.state).toBe("queued");
  });
});
