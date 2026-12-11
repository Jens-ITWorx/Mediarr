import { afterEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import type { DownloadClientAdapter, TransferLimits } from "@mediarr/download-clients";
import {
  locationFromAddress,
  parseJellyfinSessions,
  parsePlexSessions,
  type MediaServerLiveSession,
} from "@mediarr/integrations";
import { applyBandwidthSchedules, saveBandwidthSchedule } from "./services/bandwidthSchedule.js";
import {
  assessRemoteStreams,
  readRemoteStreamSettings,
  readRemoteStreamState,
  recordRemoteStreamApplied,
  remoteStreamOverride,
  runRemoteStreamCheck,
  saveRemoteStreamSettings,
} from "./services/remoteStreamThrottle.js";

const session = (location: MediaServerLiveSession["location"]): MediaServerLiveSession => ({
  user: "anna",
  player: "Phone",
  title: "Film",
  grandparentTitle: null,
  state: "playing",
  decision: "direct-play",
  resolution: null,
  bitrateKbps: null,
  reasons: [],
  video: null,
  audio: null,
  subtitlesBurnedIn: false,
  path: null,
  location,
});
const on = { version: 1 as const, enabled: true, downloadKiBps: 512, uploadKiBps: null };

describe("FE010 remote-stream detection", () => {
  it("reads LAN/WAN from what the server reports, never guessing", () => {
    expect(locationFromAddress("192.168.1.20")).toBe("lan");
    expect(locationFromAddress("10.0.0.5:51234")).toBe("lan");
    expect(locationFromAddress("8.8.8.8")).toBe("wan");
    expect(locationFromAddress("[2a00:1450:4001::1]:443")).toBe("wan");
    expect(locationFromAddress("phone.local")).toBeNull();
    expect(locationFromAddress(null)).toBeNull();
    const plex = parsePlexSessions({
      MediaContainer: {
        Metadata: [
          { title: "A", Player: { state: "playing" }, Session: { location: "wan" } },
          { title: "B", Player: { state: "playing", local: true } },
          { title: "C", Player: { state: "playing" } },
        ],
      },
    });
    expect(plex.map((item) => item.location)).toEqual(["wan", "lan", null]);
    const jelly = parseJellyfinSessions([
      { NowPlayingItem: { Name: "X" }, RemoteEndPoint: "81.82.83.84", PlayState: {} },
    ]);
    expect(jelly[0]!.location).toBe("wan");
  });

  it("only a WAN session switches the rule on; unknown or failed checks keep the schedule", () => {
    expect(assessRemoteStreams({ ...on, enabled: false }, [{ sessions: [session("wan")] }])).toMatchObject({
      active: false,
      reason: "disabled",
    });
    expect(assessRemoteStreams(on, [])).toMatchObject({ active: false, reason: "no-media-server" });
    expect(assessRemoteStreams(on, [{ sessions: [session("lan"), session("wan")] }])).toMatchObject({
      active: true,
      reason: "remote-stream",
      remoteSessions: 1,
      lanSessions: 1,
    });
    expect(assessRemoteStreams(on, [{ sessions: [session(null)] }])).toMatchObject({
      active: false,
      reason: "location-unknown",
    });
    expect(assessRemoteStreams(on, [{ sessions: null }])).toMatchObject({ active: false, reason: "check-failed" });
    expect(assessRemoteStreams(on, [{ sessions: [] }])).toMatchObject({ active: false, reason: "no-remote-stream" });
  });

  it("rejects an enabled rule without any limit", async () => {
    const ctx = await createSqliteTestDb();
    try {
      await expect(
        saveRemoteStreamSettings(ctx.handle.db, { ...on, downloadKiBps: null }, async () => undefined)
      ).rejects.toThrow();
      expect((await readRemoteStreamSettings(ctx.handle.db)).enabled).toBe(false);
    } finally {
      await ctx.cleanup();
    }
  });
});

describe("FE010 remote-stream throttle pass", () => {
  let ctx: TestDbContext;
  afterEach(async () => ctx?.cleanup());

  it("lowers through the guarded pass during a remote stream, records suppression, and restores after", async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    await db
      .insertInto("download_clients")
      .values({
        id: "qb",
        name: "qb",
        kind: "fake",
        enabled: 1,
        priority: 0,
        host: "fixture.invalid",
        port: 1,
        use_ssl: 0,
        url_base: null,
        username: null,
        password: null,
        api_key: null,
        category: null,
        settings: "{}",
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    // a schedule window caps upload; the remote rule caps download
    await saveBandwidthSchedule(
      db,
      "qb",
      { version: 1, windows: [{ start: "00:00", end: "23:59", downloadKiBps: 4096, uploadKiBps: 100 }] },
      async () => undefined
    );
    await saveRemoteStreamSettings(db, on, async () => undefined);
    const calls: TransferLimits[] = [];
    const adapter = {
      capabilities: { supportsTransferLimits: true },
      setTransferLimits: async (_cap: unknown, _config: unknown, limits: TransferLimits) => {
        calls.push(limits);
      },
    } as unknown as DownloadClientAdapter;
    const pass = async (allowed: boolean) => {
      const override = await remoteStreamOverride(db);
      const result = await applyBandwidthSchedules({
        db,
        override,
        adapterFor: () => adapter,
        authorize: async () => (allowed ? await mintTestCapability("EXTERNAL_MUTATION", "test") : null),
        configFor: () => ({}) as never,
        now: new Date(2026, 10, 10, 12, 0),
      });
      if (!("skipped" in result) && result.failed.length === 0) await recordRemoteStreamApplied(db, override !== null);
      return result;
    };
    let sessions: MediaServerLiveSession[] = [session("wan")];
    let requested = 0;
    const check = (allowed: boolean) =>
      runRemoteStreamCheck({
        db,
        servers: async () => [{ sessions: async () => sessions }],
        externalChangesAllowed: async () => allowed,
        requestBandwidthPass: async () => {
          requested++;
        },
      });

    // Observe: the verdict is visible but no pass is requested and nothing reaches the client
    const observed = await check(false);
    expect(observed).toMatchObject({ active: true, externalChanges: "suppressed", applied: null });
    expect(requested).toBe(0);
    expect(await pass(false)).toMatchObject({ skipped: expect.any(String) });
    expect(calls).toEqual([]);

    // Allowed: a pass is requested and applies the stricter of both limits
    await check(true);
    expect(requested).toBe(1);
    await pass(true);
    expect(calls.at(-1)).toEqual({ downloadBytesPerSecond: 512 * 1024, uploadBytesPerSecond: 100 * 1024 });
    expect((await readRemoteStreamState(db))?.applied?.active).toBe(true);
    // steady state: no new request while the stream continues
    await check(true);
    expect(requested).toBe(1);

    // the stream ends: one more pass restores the schedule's own limits
    sessions = [];
    const ended = await check(true);
    expect(ended).toMatchObject({ active: false, reason: "no-remote-stream" });
    expect(requested).toBe(2);
    await pass(true);
    expect(calls.at(-1)).toEqual({ downloadBytesPerSecond: 4096 * 1024, uploadBytesPerSecond: 100 * 1024 });
    expect((await readRemoteStreamState(db))?.applied?.active).toBe(false);
  });
});
