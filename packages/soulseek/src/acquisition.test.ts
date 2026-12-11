import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { SlskdClient } from "./client.js";
import { SoulseekAcquisition, albumEscalation, missingTrackEscalation } from "./acquisition.js";
import { SlskdDownloadExecutor } from "./executor.js";
import { CandidateSnapshotStore } from "./snapshot.js";
import type { WantedTrack } from "./matching.js";

/** Scriptable mock slskd server. */
interface Script {
  apiKeyRequired: string | null;
  version: string;
  responsesByQuery: Record<string, unknown[]>; // searchText -> peer responses
  transfers: Record<string, unknown[]>; // username -> transfer files
  down: boolean;
  batchFailures: { filename: string; message: string }[];
  batchAccepted: unknown[];
  cancelled: string[];
}

let server: Server;
let base: string;
let script: Script;
let ctx: TestDbContext;

function json(res: ServerResponse, code: number, body: unknown): void {
  res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
}

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  script = {
    apiKeyRequired: "secret",
    version: "0.26.0",
    responsesByQuery: {},
    transfers: {},
    down: false,
    batchFailures: [],
    batchAccepted: [],
    cancelled: [],
  };
  const searches = new Map<string, unknown[]>();
  server = createServer((req: IncomingMessage, res) => {
    if (script.down) {
      res.destroy();
      return;
    }
    if (script.apiKeyRequired && req.headers["x-api-key"] !== script.apiKeyRequired)
      return json(res, 401, { error: "unauthorized" });
    const url = new URL(req.url ?? "", base);
    const p = url.pathname;
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      if (p === "/api/v0/application") return json(res, 200, { version: script.version });
      if (p === "/api/v0/searches" && req.method === "POST") {
        const { searchText } = JSON.parse(body || "{}") as { searchText: string };
        const id = `s-${searches.size + 1}`;
        searches.set(id, script.responsesByQuery[searchText] ?? []);
        return json(res, 200, { id });
      }
      if (p.startsWith("/api/v0/searches/") && req.method === "GET") {
        const id = p.split("/").pop()!;
        return json(res, 200, { isComplete: true, responses: searches.get(id) ?? [] });
      }
      if (p === "/api/v0/transfers/downloads/batches" && req.method === "POST") {
        const request = JSON.parse(body) as { id: string; username: string };
        script.transfers[request.id] = script.batchAccepted;
        return json(res, script.batchFailures.length ? 207 : 201, {
          batch: { id: request.id, username: request.username, transfers: script.batchAccepted },
          failures: script.batchFailures,
        });
      }
      if (p.startsWith("/api/v0/transfers/downloads/batches/") && req.method === "GET") {
        const id = p.split("/").pop()!;
        return json(res, 200, { id, transfers: script.transfers[id] ?? [] });
      }
      if (p.startsWith("/api/v0/transfers/downloads/")) {
        if (req.method === "DELETE") {
          script.cancelled.push(decodeURIComponent(p.split("/").pop()!));
          return json(res, 200, {});
        }
        const username = decodeURIComponent(p.split("/").pop()!);
        if (req.method === "POST") return json(res, 201, {});
        return json(res, 200, { directories: [{ files: script.transfers[username] ?? [] }] });
      }
      json(res, 404, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(async () => {
  server.close();
  await ctx.cleanup();
});

const http = () => new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] });
const clientWith = (getApiKey: () => Promise<string | null>) =>
  new SlskdClient(http(), { baseUrl: base, getApiKey });
const wanted3: WantedTrack[] = [
  { id: "t1", trackNumber: 1, discNumber: 1, title: "Speak to Me", durationSeconds: 90 },
  { id: "t2", trackNumber: 2, discNumber: 1, title: "Breathe", durationSeconds: 163 },
  { id: "t3", trackNumber: 3, discNumber: 1, title: "On the Run", durationSeconds: 216 },
];
const POLICY = { requireComplete: true, minFormatTier: "lossless" as const };

describe("search dispatch authority", () => {
  it.each(["capabilities", "batch", "cleanup"])(
    "rechecks current authority after credential I/O for %s",
    async (phase) => {
      let keys = 0,
        revoked = false;
      const requests: string[] = [];
      const client = new SlskdClient(
        {
          request: async (url, options) => {
            const method = options?.method ?? "GET";
            requests.push(method);
            const body = JSON.stringify(
              method === "POST"
                ? {
                    batch: {
                      id: JSON.parse(String(options?.body)).id,
                      username: "fixture",
                      transfers: [{ id: "accepted" }],
                    },
                    failures: [{ filename: "rejected.flac", message: "fixture" }],
                  }
                : { version: "0.26.0", transfers: [] }
            );
            return {
              statusCode: 200,
              headers: {},
              body: Buffer.from(body),
              url: String(url),
              text: () => body,
              json: () => JSON.parse(body),
            };
          },
        },
        {
          baseUrl: "http://fixture.invalid",
          getApiKey: async () => {
            if (++keys === (phase === "cleanup" ? 3 : 1)) revoked = true;
            return "fixture-only";
          },
        }
      );
      const guard = async () => {
        if (revoked) throw new Error("Revoked");
      };
      if (phase === "capabilities")
        expect((await client.capabilities(guard)).reachable).toBe(false);
      if (phase === "batch")
        await expect(client.batch("fixture", guard)).rejects.toThrow("Revoked");
      if (phase === "cleanup")
        await expect(
          client.enqueue("fixture", [{ filename: "file.flac", size: 1 }], undefined, guard)
        ).rejects.toThrow();
      expect(requests).toEqual(phase === "cleanup" ? ["GET", "POST"] : []);
    }
  );
  it.each([1, 2])("rechecks after credential I/O before search request %s", async (revokeAt) => {
    let credentials = 0,
      revoked = false;
    const requests: string[] = [];
    const client = new SlskdClient(
      {
        request: async (url, options) => {
          requests.push(`${options?.method ?? "GET"} ${String(url)}`);
          const body = JSON.stringify({ id: "search", isComplete: true, responses: [] });
          return {
            statusCode: 200,
            headers: {},
            body: Buffer.from(body),
            url: String(url),
            text: () => body,
            json: () => JSON.parse(body),
          };
        },
      },
      {
        baseUrl: "http://fixture.invalid",
        getApiKey: async () => {
          if (++credentials === revokeAt) revoked = true;
          return "fixture-only";
        },
      }
    );
    await expect(
      client.search("Album", {
        beforeRequest: async () => {
          if (revoked) throw new Error("Revoked");
        },
      })
    ).rejects.toThrow("Revoked");
    expect(requests).toHaveLength(revokeAt - 1);
  });
});

describe("bounded missing-track escalation", () => {
  it("uses disc/track order without mutating input and keeps artist plus title", () => {
    const input = [wanted3[2]!, wanted3[0]!, wanted3[1]!];
    expect(missingTrackEscalation("Pink Floyd", input)).toEqual([
      { strategy: "missing track", query: "Pink Floyd Speak to Me" },
      { strategy: "missing track", query: "Pink Floyd Breathe" },
      { strategy: "missing track", query: "Pink Floyd On the Run" },
    ]);
    expect(input[0]!.id).toBe("t3");
  });
  it("deduplicates queries and caps the fallback at ten searches", () => {
    const tracks = Array.from({ length: 30 }, (_, index) => ({
      ...wanted3[0]!,
      id: `t${index}`,
      trackNumber: index + 1,
      title: `Track ${Math.floor(index / 2)}`,
    }));
    const terms = missingTrackEscalation("Artist", tracks);
    expect(terms).toHaveLength(10);
    expect(new Set(terms.map((term) => term.query)).size).toBe(10);
    expect(terms.at(-1)!.query).toBe("Artist Track 9");
  });
  it("does not send empty, overlong or control-bearing search terms", () => {
    expect(
      missingTrackEscalation(
        "Artist",
        ["", "   ", "Bad\nTitle", "x".repeat(512)].map((title) => ({ ...wanted3[0]!, title }))
      )
    ).toEqual([]);
    expect(missingTrackEscalation("Bad\u0000Artist", wanted3)).toEqual([]);
    expect(missingTrackEscalation(" ", wanted3)).toEqual([]);
  });
});
const flacResponse = (username: string, over: Record<string, unknown> = {}) => ({
  username,
  hasFreeUploadSlot: true,
  uploadSpeed: 5_000_000,
  queueLength: 0,
  files: [
    { filename: `@@/DSotM/01 Speak to Me.flac`, size: 30_000_000 },
    { filename: `@@/DSotM/02 Breathe.flac`, size: 30_000_000 },
    { filename: `@@/DSotM/03 On the Run.flac`, size: 30_000_000 },
  ],
  ...over,
});

describe("capabilities + outage", () => {
  it("discovers reachable + version", async () => {
    const caps = await clientWith(async () => "secret").capabilities();
    expect(caps.reachable).toBe(true);
    expect(caps.version).toBe("0.26.0");
    expect(caps.supportsDownloads).toBe(true);
  });
  it("reports legacy slskd as searchable but not safe for isolated downloads", async () => {
    script.version = "0.25.1";
    const caps = await clientWith(async () => "secret").capabilities();
    expect(caps.reachable).toBe(true);
    expect(caps.supportsSearch).toBe(true);
    expect(caps.supportsDownloads).toBe(false);
  });
  it("reports NOT reachable when slskd is down (Mediarr stays healthy)", async () => {
    script.down = true;
    const caps = await clientWith(async () => "secret").capabilities();
    expect(caps.reachable).toBe(false);
  });
  it("acquisition degrades cleanly when unconfigured or unauthorized", async () => {
    const acqUnconfigured = new SoulseekAcquisition(
      ctx.handle.db,
      clientWith(async () => null)
    );
    const d1 = await acqUnconfigured.searchAndDecide(
      "album:x",
      albumEscalation("Pink Floyd", "DSotM"),
      wanted3,
      POLICY
    );
    expect(d1.degraded).toBe(true);
    expect(d1.reason).toMatch(/not-configured/);

    const acqUnauthorized = new SoulseekAcquisition(
      ctx.handle.db,
      clientWith(async () => "wrong-key")
    );
    const d2 = await acqUnauthorized.searchAndDecide(
      "album:x",
      albumEscalation("Pink Floyd", "DSotM"),
      wanted3,
      POLICY
    );
    expect(d2.degraded).toBe(true);
    expect(d2.reason).toMatch(/unauthorized/);
  });
});

describe("search + decision + immutable snapshots", () => {
  it.each([
    { names: ["CD1/01 Opening.flac", "CD2/01 Closing.flac"], complete: true },
    { names: ["CD1 - 01 Opening.flac", "CD2 - 01 Closing.flac"], complete: true },
  ])(
    "selects complete same-parent disc folders without rewriting remote filenames",
    async ({ names, complete }) => {
      const tracks = [
        { ...wanted3[0]!, id: "disc-one", title: "Opening" },
        { ...wanted3[0]!, id: "disc-two", discNumber: 2, title: "Closing" },
      ];
      script.responsesByQuery["multidisc"] = [
        flacResponse("peer", {
          files: names.map((name) => ({ filename: `@@/Album/${name}`, size: 100 })),
        }),
      ];
      const result = await new SoulseekAcquisition(
        ctx.handle.db,
        clientWith(async () => "secret")
      ).searchAndDecide(
        "album:folder-proof",
        [{ strategy: "album", query: "multidisc" }],
        tracks,
        POLICY
      );
      expect(result.winner !== null).toBe(complete);
      expect(result.evaluations).toHaveLength(names[0]!.includes("/") ? 3 : 1);
      expect(result.winner?.candidate.folder).toBe("@@/Album");
      expect(result.winner?.candidate.files.map((file) => file.filename)).toEqual(
        names.map((name) => `@@/Album/${name}`)
      );
      const snapshots = await new CandidateSnapshotStore(ctx.handle.db).list("album:folder-proof");
      expect(snapshots.filter((snapshot) => snapshot.decision === "selected")).toHaveLength(
        complete ? 1 : 0
      );
      expect(script.transfers).toEqual({});
    }
  );

  it("rejects a wrong-disc search hit before selecting and snapshotting a matching disc", async () => {
    const track = { ...wanted3[0]!, id: "disc-two-opening", discNumber: 2 };
    script.responsesByQuery["Pink Floyd Speak to Me"] = [
      flacResponse("wrong-disc", {
        files: [{ filename: "@@/Album/CD1/01 Speak to Me.flac", size: 100 }],
      }),
      flacResponse("correct-disc", {
        files: [{ filename: "@@/Album/CD2/01 Speak to Me.flac", size: 100 }],
      }),
    ];
    const acq = new SoulseekAcquisition(
      ctx.handle.db,
      clientWith(async () => "secret")
    );
    const result = await acq.searchAndDecide(
      "album:multidisc",
      missingTrackEscalation("Pink Floyd", [track]),
      [track],
      { ...POLICY, requireComplete: false }
    );
    expect(result.winner?.candidate.username).toBe("correct-disc");
    const snapshots = await new CandidateSnapshotStore(ctx.handle.db).list("album:multidisc");
    const refused = snapshots.find((snapshot) => snapshot.candidate.username === "wrong-disc");
    expect(refused?.decision).toBe("rejected");
    expect(refused?.reason).toContain("no wanted tracks matched");
    expect(
      snapshots.find((snapshot) => snapshot.candidate.username === "correct-disc")?.decision
    ).toBe("selected");
    expect(script.transfers).toEqual({});
  });

  it.each(["mixed-format", "other-peer", "other-parent", "basename-collision"])(
    "does not certify a complete album from %s disc folders",
    async (kind) => {
      const tracks = [
        { ...wanted3[0]!, id: "disc-one", title: "Opening" },
        { ...wanted3[0]!, id: "disc-two", discNumber: 2, title: "Closing" },
      ];
      const first = { filename: "@@/Album/CD1/01 Opening.flac", size: 100 };
      const second = {
        filename:
          kind === "mixed-format"
            ? "@@/Album/CD2/01 Closing.mp3"
            : kind === "other-parent"
              ? "@@/Other/CD2/01 Closing.flac"
              : kind === "basename-collision"
                ? "@@/Album/CD2/01 Opening.flac"
                : "@@/Album/CD2/01 Closing.flac",
        size: 100,
      };
      script.responsesByQuery["disc refusal"] =
        kind === "other-peer"
          ? [
              flacResponse("peer-one", { files: [first] }),
              flacResponse("peer-two", { files: [second] }),
            ]
          : [flacResponse("peer", { files: [first, second] })];
      const result = await new SoulseekAcquisition(
        ctx.handle.db,
        clientWith(async () => "secret")
      ).searchAndDecide(
        "album:disc-refusal",
        [{ strategy: "album", query: "disc refusal" }],
        tracks,
        POLICY
      );
      expect(result.winner).toBeNull();
      const snapshots = await new CandidateSnapshotStore(ctx.handle.db).list("album:disc-refusal");
      expect(snapshots.every((snapshot) => snapshot.decision === "rejected")).toBe(true);
      expect(script.transfers).toEqual({});
      if (kind === "mixed-format")
        expect(
          snapshots.some(
            (snapshot) =>
              snapshot.candidate.folder === "@@/Album" &&
              snapshot.reason?.includes("below required lossless")
          )
        ).toBe(true);
    }
  );

  it("keeps an aggregated snapshot immutable when the peer later loses one disc", async () => {
    const tracks = [
      { ...wanted3[0]!, id: "first", title: "Opening" },
      { ...wanted3[0]!, id: "second", discNumber: 2, title: "Closing" },
    ];
    script.responsesByQuery["mutable discs"] = [
      flacResponse("peer", {
        files: ["CD1/01 Opening.flac", "CD2/01 Closing.flac"].map((name) => ({
          filename: `@@/Album/${name}`,
          size: 100,
        })),
      }),
    ];
    const acquisition = new SoulseekAcquisition(
      ctx.handle.db,
      clientWith(async () => "secret")
    );
    const first = await acquisition.searchAndDecide(
      "album:mutable-discs",
      [{ strategy: "album", query: "mutable discs" }],
      tracks,
      POLICY
    );
    const store = new CandidateSnapshotStore(ctx.handle.db);
    const saved = await store.get(first.selectedSnapshotId!);
    expect(saved?.candidate.files).toHaveLength(2);
    script.responsesByQuery["mutable discs"] = [
      flacResponse("peer", { files: [{ filename: "@@/Album/CD1/01 Opening.flac", size: 100 }] }),
    ];
    const second = await acquisition.searchAndDecide(
      "album:mutable-discs",
      [{ strategy: "album", query: "mutable discs" }],
      tracks,
      POLICY
    );
    expect(second.winner).toBeNull();
    expect(await store.get(first.selectedSnapshotId!)).toEqual(saved);
  });

  it("always snapshots the selected candidate even below five policy-rejected complete candidates", async () => {
    const ignoredPeers = Array.from({ length: 5 }, (_, index) => `ignored-${index}`);
    script.responsesByQuery["Pink Floyd DSotM"] = [
      ...ignoredPeers.map((username) => flacResponse(username)),
      flacResponse("accepted-partial", {
        files: [{ filename: "@@/DSotM/01 Speak to Me.flac", size: 100 }],
      }),
    ];
    const acq = new SoulseekAcquisition(
      ctx.handle.db,
      clientWith(async () => "secret")
    );
    const decision = await acq.searchAndDecide(
      "album:partial",
      albumEscalation("Pink Floyd", "DSotM"),
      wanted3,
      { ...POLICY, requireComplete: false, ignoredPeers }
    );
    expect(decision.winner?.candidate.username).toBe("accepted-partial");
    const snapshots = await new CandidateSnapshotStore(ctx.handle.db).list("album:partial");
    expect(snapshots).toHaveLength(5);
    const selected = snapshots.find((snapshot) => snapshot.decision === "selected");
    expect(selected?.candidate.username).toBe("accepted-partial");
    expect(selected?.matchEvidence.identityEvidence).toMatchObject({
      verified: true,
      basis: "canonical_title_majority",
    });
    expect(decision.snapshotIds).toContain(selected?.id);
    expect(decision.selectedSnapshotId).toBe(selected?.id);
    expect(snapshots.filter((snapshot) => snapshot.decision === "rejected")).toHaveLength(4);
  });

  it("returns the last decision's persisted evidence IDs when no candidate wins", async () => {
    script.responsesByQuery["DSotM"] = [
      flacResponse("incomplete", { files: [{ filename: "@@/DSotM/01.flac", size: 100 }] }),
    ];
    const acq = new SoulseekAcquisition(
      ctx.handle.db,
      clientWith(async () => "secret")
    );
    const decision = await acq.searchAndDecide(
      "album:no-winner",
      albumEscalation("Pink Floyd", "DSotM"),
      wanted3,
      POLICY
    );
    expect(decision.winner).toBeNull();
    expect(decision.selectedSnapshotId).toBeNull();
    const snapshots = await new CandidateSnapshotStore(ctx.handle.db).list("album:no-winner");
    expect(snapshots).toHaveLength(1);
    expect(decision.snapshotIds).toEqual([snapshots[0]!.id]);
    expect(snapshots[0]?.searchId).toBe(decision.searchId);
  });

  it.each([
    ["ambiguous tracks", ["01-02-03 Speak to Me.flac"], "missing expected track"],
    [
      "mixed formats",
      ["01 Speak to Me.flac", "02 Breathe.mp3", "03 On the Run.mp3"],
      "below required lossless",
    ],
  ])("persists rejected %s before selecting a valid fallback", async (_label, names, reason) => {
    script.responsesByQuery["Pink Floyd DSotM"] = [
      flacResponse("rejected-peer", {
        files: (names as string[]).map((name) => ({
          filename: `@@/DSotM/${name}`,
          size: 30_000_000,
        })),
      }),
    ];
    script.responsesByQuery["DSotM"] = [flacResponse("valid-fallback")];
    const acq = new SoulseekAcquisition(
      ctx.handle.db,
      clientWith(async () => "secret")
    );
    const result = await acq.searchAndDecide(
      "album:safe-fallback",
      albumEscalation("Pink Floyd", "DSotM"),
      wanted3,
      POLICY
    );
    expect(result.winner?.candidate.username).toBe("valid-fallback");
    expect(result.strategyUsed).toBe("album only");
    const snapshots = await new CandidateSnapshotStore(ctx.handle.db).list("album:safe-fallback");
    const rejected = snapshots.find((snapshot) => snapshot.candidate.username === "rejected-peer");
    expect(rejected?.decision).toBe("rejected");
    expect(rejected?.matchEvidence.identityEvidence).toMatchObject({
      verified: true,
      basis: "canonical_title_majority",
    });
    expect(rejected?.reason).toContain(reason);
    expect(snapshots.filter((snapshot) => snapshot.decision === "selected")).toHaveLength(1);
    expect(script.transfers).toEqual({});
  });

  it("selects the correct complete FLAC peer and persists snapshots", async () => {
    script.responsesByQuery["Pink Floyd DSotM"] = [
      flacResponse("goodpeer"),
      {
        username: "lossy",
        uploadSpeed: 50_000_000,
        hasFreeUploadSlot: true,
        files: [{ filename: "@@/01.mp3", size: 5_000_000 }],
      },
    ];
    const acq = new SoulseekAcquisition(
      ctx.handle.db,
      clientWith(async () => "secret")
    );
    const decision = await acq.searchAndDecide(
      "album:pf-dsotm",
      albumEscalation("Pink Floyd", "DSotM"),
      wanted3,
      POLICY
    );
    expect(decision.winner?.candidate.username).toBe("goodpeer");
    expect(decision.strategyUsed).toBe("exact artist+album");
    expect(decision.snapshotIds.length).toBeGreaterThan(0);

    // the snapshot is immutable: mutating the peer folder later does NOT change history
    const store = new CandidateSnapshotStore(ctx.handle.db);
    const before = await store.list("album:pf-dsotm");
    const winnerSnap = before.find((s) => s.decision === "selected")!;
    expect(winnerSnap.candidate.audioFileCount).toBe(3);
    expect(winnerSnap.matchEvidence.identityEvidence).toMatchObject({
      verified: true,
      basis: "canonical_title_majority",
      canonicalTitleHits: 3,
    });
    // peer now changes its folder (fewer files) and a re-search runs
    script.responsesByQuery["Pink Floyd DSotM"] = [
      flacResponse("goodpeer", {
        files: [{ filename: "@@/DSotM/01 Speak to Me.flac", size: 30_000_000 }],
      }),
    ];
    await acq.searchAndDecide(
      "album:pf-dsotm",
      albumEscalation("Pink Floyd", "DSotM"),
      wanted3,
      POLICY
    );
    const historic = await store.get(winnerSnap.id);
    expect(historic?.candidate.audioFileCount).toBe(3); // unchanged — history is immutable
  });

  it("escalates to an alias strategy when the exact query yields nothing", async () => {
    script.responsesByQuery["The Floyd DSotM"] = [flacResponse("aliaspeer")];
    const acq = new SoulseekAcquisition(
      ctx.handle.db,
      clientWith(async () => "secret")
    );
    const decision = await acq.searchAndDecide(
      "album:x",
      albumEscalation("Pink Floyd", "DSotM", { artist: ["The Floyd"] }),
      wanted3,
      POLICY
    );
    expect(decision.winner?.candidate.username).toBe("aliaspeer");
    expect(decision.strategyUsed).toBe("artist alias");
  });
});

describe("download executor lifecycle + peer offline", () => {
  it("enqueues audio files and reports completion", async () => {
    script.responsesByQuery["Pink Floyd DSotM"] = [flacResponse("dlpeer")];
    const client = clientWith(async () => "secret");
    const acq = new SoulseekAcquisition(ctx.handle.db, client);
    const decision = await acq.searchAndDecide(
      "album:x",
      albumEscalation("Pink Floyd", "DSotM"),
      wanted3,
      POLICY
    );
    const executor = new SlskdDownloadExecutor(client);
    const started = await executor.start(decision.winner!.candidate);
    expect(started.files).toHaveLength(3);

    // slskd reports all three completed
    script.transfers[started.batchId] = started.files.map((f) => ({
      id: f.filename,
      filename: f.filename,
      size: f.size,
      bytesTransferred: f.size,
      averageSpeed: 4_000_000,
      state: "Completed, Succeeded",
    }));
    const status = await executor.poll(decision.winner!.candidate, started.batchId);
    expect(status.state).toBe("completed");
    expect(status.completedFiles).toHaveLength(3);
  });

  it("treats a vanished peer as a normal failure (peer-offline), not a crash", async () => {
    script.responsesByQuery["Pink Floyd DSotM"] = [flacResponse("gonepeer")];
    const client = clientWith(async () => "secret");
    const acq = new SoulseekAcquisition(ctx.handle.db, client);
    const decision = await acq.searchAndDecide(
      "album:x",
      albumEscalation("Pink Floyd", "DSotM"),
      wanted3,
      POLICY
    );
    // no transfers reported for this peer => offline
    const executor = new SlskdDownloadExecutor(client);
    const status = await executor.poll(decision.winner!.candidate, "missing-batch");
    expect(status.state).toBe("peer-offline");
    await acq.recordPeerOutcome("gonepeer", "offline"); // history informs future scoring
    const hist = await ctx.handle.db
      .selectFrom("soulseek_peer_history")
      .selectAll()
      .where("username", "=", "gonepeer")
      .executeTakeFirst();
    expect(hist?.failures).toBe(1);
  });

  it("cancels every accepted transfer when slskd partially rejects a batch", async () => {
    script.responsesByQuery["Pink Floyd DSotM"] = [flacResponse("partialpeer")];
    const client = clientWith(async () => "secret");
    const decision = await new SoulseekAcquisition(ctx.handle.db, client).searchAndDecide(
      "album:x",
      albumEscalation("Pink Floyd", "DSotM"),
      wanted3,
      POLICY
    );
    const accepted = decision.winner!.candidate.files[0]!;
    script.batchAccepted = [
      { id: "accepted-1", filename: accepted.filename, size: accepted.sizeBytes, state: "Queued" },
    ];
    script.batchFailures = [
      { filename: decision.winner!.candidate.files[1]!.filename, message: "peer rejected" },
    ];
    await expect(
      new SlskdDownloadExecutor(client).start(decision.winner!.candidate)
    ).rejects.toThrow(/partially rejected/);
    expect(script.cancelled).toEqual(["accepted-1"]);
  });
});
