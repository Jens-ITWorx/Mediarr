import { describe, expect, it } from "vitest";
import { evidenceJob, importOutcomeFromPlan, queueEstimate, type QueueEvidenceJob } from "./services/downloadRowEvidence.js";

const job = (over: Partial<QueueEvidenceJob> & { id: string }): QueueEvidenceJob => ({
  state: "queued",
  queuePosition: null,
  sizeBytes: 1000,
  downloadedBytes: 0,
  downloadSpeed: null,
  ...over,
});

describe("queueEstimate (OP125)", () => {
  it("is absent for a job that is not queued", () => {
    expect(queueEstimate(job({ id: "a", state: "downloading" }), [])).toBeNull();
  });

  it("is unknown when the client gives no queue order", () => {
    expect(queueEstimate(job({ id: "a" }), [job({ id: "a" })])).toEqual({ position: null, expectedStartSeconds: null });
  });

  it("is unknown when another queued job has no order (a partial order would be a guess)", () => {
    const target = job({ id: "a", queuePosition: 3 });
    expect(queueEstimate(target, [target, job({ id: "b" })])).toEqual({ position: null, expectedStartSeconds: null });
  });

  it("ranks among queued jobs and estimates from the bytes ahead and the current speed", () => {
    const target = job({ id: "t", queuePosition: 7 });
    const all = [
      job({ id: "d1", state: "downloading", sizeBytes: 1000, downloadedBytes: 400, downloadSpeed: 10 }),
      job({ id: "d2", state: "downloading", sizeBytes: 500, downloadedBytes: 100, downloadSpeed: 10 }),
      job({ id: "q1", queuePosition: 5, sizeBytes: 200, downloadedBytes: 0 }),
      job({ id: "q9", queuePosition: 9, sizeBytes: 9999, downloadedBytes: 0 }),
      target,
    ];
    // ahead: 600 + 400 + 200 = 1200 bytes at 20 B/s
    expect(queueEstimate(target, all)).toEqual({ position: 2, expectedStartSeconds: 60 });
  });

  it("keeps the position but no start when a downloading job reports no speed", () => {
    const target = job({ id: "t", queuePosition: 1 });
    const all = [job({ id: "d", state: "downloading", downloadSpeed: null }), target];
    expect(queueEstimate(target, all)).toEqual({ position: 1, expectedStartSeconds: null });
  });

  it("keeps the position but no start when nothing is moving", () => {
    const target = job({ id: "t", queuePosition: 1 });
    const all = [job({ id: "d", state: "downloading", downloadSpeed: 0 }), target];
    expect(queueEstimate(target, all)).toEqual({ position: 1, expectedStartSeconds: null });
  });

  it("keeps the position but no start when a job ahead has no known size", () => {
    const target = job({ id: "t", queuePosition: 2 });
    const all = [job({ id: "q", queuePosition: 1, sizeBytes: null }), target];
    expect(queueEstimate(target, all)).toEqual({ position: 2, expectedStartSeconds: null });
  });

  it("reads Postgres bigint strings", () => {
    expect(evidenceJob({ id: "x", state: "queued", queue_position: "4", size_bytes: "10", downloaded_bytes: null, download_speed: undefined }))
      .toEqual({ id: "x", state: "queued", queuePosition: 4, sizeBytes: 10, downloadedBytes: null, downloadSpeed: null });
  });
});

describe("importOutcomeFromPlan (OP039 / OP063)", () => {
  const plan = JSON.stringify({
    files: [
      { targetPath: "/lib/Dune (2021)/Dune.mkv", sizeBytes: 4_000, strategy: "hardlink", role: "media" },
      { targetPath: "/lib/Dune (2021)/Dune.nl.srt", sizeBytes: 10, strategy: "copy", role: "subtitle" },
    ],
  });

  it("lists the media files with the chosen strategy and whether a placing step finished", () => {
    const outcome = importOutcomeFromPlan("completed", plan, [
      { kind: "hardlink", target_path: "/lib/Dune (2021)/Dune.mkv", state: "done" },
    ]);
    expect(outcome).toEqual({
      planStatus: "completed",
      totalFiles: 1,
      files: [{ path: "/lib/Dune (2021)/Dune.mkv", sizeBytes: 4_000, mode: "hardlink", placed: true }],
    });
  });

  it("is not placed while the placing step has not finished", () => {
    const outcome = importOutcomeFromPlan("failed", plan, [
      { kind: "hardlink", target_path: "/lib/Dune (2021)/Dune.mkv", state: "failed" },
    ]);
    expect(outcome?.files[0]?.placed).toBe(false);
  });

  it("falls back to the plan status for legacy plans without journaled steps", () => {
    expect(importOutcomeFromPlan("completed", plan, [])?.files[0]?.placed).toBe(true);
    expect(importOutcomeFromPlan("executing", plan, [])?.files[0]?.placed).toBe(false);
  });

  it("does not invent a strategy and returns null for an unreadable plan", () => {
    const odd = JSON.stringify({ files: [{ targetPath: "/x.mkv", strategy: "teleport" }] });
    expect(importOutcomeFromPlan("completed", odd, [])?.files[0]).toEqual({ path: "/x.mkv", sizeBytes: null, mode: null, placed: true });
    expect(importOutcomeFromPlan("completed", "not json", [])).toBeNull();
    expect(importOutcomeFromPlan("completed", JSON.stringify({ steps: [] }), [])).toBeNull();
  });
});
