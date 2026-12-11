import { describe, expect, it } from "vitest";
import {
  isStuckObserved,
  stuckObservedSummary,
  activityTabForGrab,
  downloadTimelineSearch,
  enabledFirst,
  grabTurnaround,
  observationSummary,
  importPhases,
  METADATA_STALL_MS,
  observedJobName,
  observedRemaining,
  releaseSourceText,
  seedGoalView,
  splitObservedJobs,
  transferBytesText,
  unknownProgressReason,
} from "./download-rows.js";
import { formatBytes, formatNumber } from "./format.js";

describe("OP045 indexer and release age", () => {
  const now = Date.parse("2026-11-10T12:00:00.000Z");
  it("names the indexer and how old the release was", () => {
    expect(releaseSourceText({ indexerName: "NZBgeek", releasePublishedAt: "2026-11-07T12:00:00.000Z" }, now)).toBe(
      "via NZBgeek · release 3 d old"
    );
  });
  it("leaves out what the server did not record, and says nothing when neither is known", () => {
    expect(releaseSourceText({ indexerName: "NZBgeek", releasePublishedAt: null }, now)).toBe("via NZBgeek");
    expect(releaseSourceText({ indexerName: null, releasePublishedAt: "2026-11-10T09:00:00.000Z" }, now)).toBe("release 3 h old");
    expect(releaseSourceText({ indexerName: " ", releasePublishedAt: "garbage" }, now)).toBeNull();
    expect(releaseSourceText({}, now)).toBeNull();
  });
});

describe("OP052 load more", () => {
  it("counts what is not on screen yet", () => {
    expect(observedRemaining(345, 200)).toBe(145);
    expect(observedRemaining(200, 200)).toBe(0);
    expect(observedRemaining(150, 200)).toBe(0);
  });
});

describe("Downloads transfer facts", () => {
  const transfer = {
    state: "downloading" as const,
    sizeBytes: 8_400_000_000,
    downloadedBytes: 3_200_000_000,
    ratio: null,
    seeding: false,
    lastSeenAt: "2026-11-06T10:00:00.000Z",
  };
  it("OP033: shows done and total bytes, falling back to progress times size", () => {
    expect(transferBytesText({ status: "downloading", progress: 0.38, transfer })).toBe(
      `${formatBytes(3_200_000_000)} of ${formatBytes(8_400_000_000)}`
    );
    expect(
      transferBytesText({ status: "downloading", progress: 0.5, transfer: { ...transfer, downloadedBytes: null, sizeBytes: 1000 } })
    ).toBe(`${formatBytes(500)} of ${formatBytes(1000)}`);
    expect(transferBytesText({ status: "sent", progress: null, transfer: null })).toBeNull();
  });
  it("OP037: explains an unknown progress", () => {
    expect(unknownProgressReason({ status: "pending", progress: null })).toBe("Not sent to the client yet");
    expect(unknownProgressReason({ status: "sent", progress: null, transfer: null })).toBe(
      "The client has not reported this download yet"
    );
    expect(unknownProgressReason({ status: "sent", progress: null, transfer: { ...transfer, state: "queued" } })).toBe(
      "Client reports no progress: still in its queue"
    );
  });
  it("OP032: a seeding row reads its ratio against the indexer's goal", () => {
    const seeding = { ...transfer, seeding: true, ratio: 0.84 };
    expect(seedGoalView({ status: "imported", progress: 1, transfer: seeding, seedRatioGoal: 1 })).toEqual({
      text: `ratio ${formatNumber(0.84)} of 1`,
      share: 0.84,
    });
    expect(seedGoalView({ status: "imported", progress: 1, transfer: seeding })).toEqual({ text: `ratio ${formatNumber(0.84)}`, share: 0 });
    expect(seedGoalView({ status: "downloading", progress: 0.3, transfer })).toBeNull();
  });
});

describe("Downloads rows", () => {
  it("opens the grab's own Activity entry in the right tab (OP030)", () => {
    expect(activityTabForGrab("downloading")).toBe("active");
    expect(activityTabForGrab("completed")).toBe("active");
    expect(activityTabForGrab("reconciliation_required")).toBe("attention");
    expect(activityTabForGrab("failed")).toBe("attention");
    expect(activityTabForGrab("imported")).toBe("history");
    expect(downloadTimelineSearch({ id: "g1", status: "sent", resourceRef: "movie:m1" })).toEqual({ entity: "movie:m1", open: "grab:g1" });
    expect(downloadTimelineSearch({ id: "g2", status: "imported", resourceRef: null })).toEqual({ tab: "history", open: "grab:g2" });
  });

  it("reads a bare info hash as fetching metadata and warns after 30 minutes (OP046)", () => {
    const now = Date.parse("2026-11-06T12:00:00Z");
    const hash = "2DAC424FB0DC1234567890ABCDEF1234567890AB";
    expect(observedJobName({ name: "Dune.2021.1080p", firstSeenAt: "2026-11-06T00:00:00Z" }, now)).toEqual({ kind: "name", name: "Dune.2021.1080p" });
    expect(observedJobName({ name: hash, firstSeenAt: new Date(now - 60_000).toISOString() }, now)).toEqual({ kind: "metadata", shortHash: "2dac424f", stalled: false });
    expect(observedJobName({ name: hash, firstSeenAt: new Date(now - METADATA_STALL_MS).toISOString() }, now)).toMatchObject({ stalled: true });
  });

  it("folds finished and seeding jobs away (OP048)", () => {
    const jobs = [
      { id: "a", state: "downloading", seeding: false },
      { id: "b", state: "completed", seeding: true },
      { id: "c", state: "completed", seeding: false },
      { id: "d", state: "queued", seeding: false },
    ];
    const { moving, settled } = splitObservedJobs(jobs);
    expect(moving.map((job) => job.id)).toEqual(["a", "d"]);
    expect(settled.map((job) => job.id)).toEqual(["b", "c"]);
  });
});

describe("import phases (VI014)", () => {
  const states = (row: { status: string; importPlanned?: boolean }) => importPhases(row)?.map((phase) => phase.state) ?? null;
  it("stays out of the way while a download is still transferring", () => {
    expect(importPhases({ status: "downloading" })).toBeNull();
    expect(importPhases({ status: "sent" })).toBeNull();
  });
  it("fills one phase at a time once the client is done", () => {
    expect(states({ status: "completed" })).toEqual(["done", "active", "pending"]);
    expect(states({ status: "completed", importPlanned: true })).toEqual(["done", "done", "active"]);
    expect(states({ status: "imported" })).toEqual(["done", "done", "done"]);
  });
  it("marks the phase that needs a person", () => {
    expect(states({ status: "reconciliation_required" })).toEqual(["done", "attention", "pending"]);
    expect(states({ status: "reconciliation_required", importPlanned: true })).toEqual(["done", "done", "attention"]);
  });
});

describe("switched-off clients fold together (OP058)", () => {
  it("splits enabled from disabled and keeps order", () => {
    const clients = [
      { id: "a", enabled: true },
      { id: "b", enabled: false },
      { id: "c", enabled: true },
    ];
    expect(enabledFirst(clients).enabled.map((c) => c.id)).toEqual(["a", "c"]);
    expect(enabledFirst(clients).disabled.map((c) => c.id)).toEqual(["b"]);
  });
});

describe("grab to import turnaround (OP064)", () => {
  it("names the time for imported rows only", () => {
    const grabbedAt = "2026-11-06T10:00:00.000Z";
    expect(grabTurnaround({ status: "imported", grabbedAt, completedAt: "2026-11-06T10:42:00.000Z" })).toBe("in after 42 min");
    expect(grabTurnaround({ status: "failed", grabbedAt, completedAt: "2026-11-06T10:42:00.000Z" })).toBeNull();
    expect(grabTurnaround({ status: "imported", grabbedAt, completedAt: null })).toBeNull();
  });
});

describe("observation summary per client (OP050)", () => {
  it("counts the clients read and names the unreachable ones", () => {
    const client = (name: string, state: string, enabled = true) => ({ name, enabled, health: { state } });
    expect(observationSummary([client("qBit", "healthy"), client("SAB", "healthy"), client("Old", "failed", false)])).toBe(
      "2 clients read"
    );
    expect(observationSummary([client("qBit", "healthy"), client("Deluge unraid", "failed")])).toBe(
      "1 client read · Deluge unraid not reachable"
    );
    expect(observationSummary([])).toBeNull();
  });
});

describe("stuck observed downloads (AU-G02)", () => {
  const now = Date.parse("2026-11-10T12:00:00Z");
  const old = "2026-10-01T00:00:00Z", fresh = "2026-11-09T00:00:00Z";
  const job = (extra: Record<string, unknown>) => ({ state: "paused", progress: 0, seeding: false, firstSeenAt: old, sizeBytes: 100, ...extra }) as never;
  it("marks long-paused and long-idle jobs, not fresh, seeding or finished ones", () => {
    expect(isStuckObserved(job({}), now)).toBe(true);
    expect(isStuckObserved(job({ state: "downloading", progress: 0 }), now)).toBe(true);
    expect(isStuckObserved(job({ firstSeenAt: fresh }), now)).toBe(false);
    expect(isStuckObserved(job({ state: "downloading", progress: 0.4 }), now)).toBe(false);
    expect(isStuckObserved(job({ seeding: true }), now)).toBe(false);
    expect(isStuckObserved(job({ state: "completed", progress: 1 }), now)).toBe(false);
  });
  it("counts stuck jobs and their size", () => {
    expect(stuckObservedSummary([job({}), job({ sizeBytes: null }), job({ firstSeenAt: fresh })], now)).toEqual({ count: 2, bytes: 100 });
  });
});
