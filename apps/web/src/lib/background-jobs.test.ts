import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_BACKGROUND_JOBS,
  backgroundJobToast,
  backgroundJobs,
  handOverJob,
  isTerminalJobStatus,
  jobsForActor,
  reclaimJob,
  resetBackgroundJobs,
} from "./background-jobs.js";

afterEach(() => resetBackgroundJobs());

describe("jobs that report after you leave the page (MA020)", () => {
  it("follows a handed-over job once and stops when its page takes it back", () => {
    handOverJob({ jobId: "j1", label: "Search", actor: "a", refreshKeys: ["movies"] });
    handOverJob({ jobId: "j1", label: "Search again", actor: "a", refreshKeys: [] });
    expect(backgroundJobs()).toHaveLength(1);
    expect(backgroundJobs()[0]?.label).toBe("Search again");
    reclaimJob("j1");
    expect(backgroundJobs()).toHaveLength(0);
  });
  it("keeps a bounded list and ignores jobs without an actor", () => {
    handOverJob({ jobId: "x", label: "x", actor: "", refreshKeys: [] });
    for (let index = 0; index < MAX_BACKGROUND_JOBS + 2; index++)
      handOverJob({ jobId: `j${index}`, label: "l", actor: "a", refreshKeys: [] });
    expect(backgroundJobs()).toHaveLength(MAX_BACKGROUND_JOBS);
    expect(backgroundJobs()[0]?.jobId).toBe("j2");
  });
  it("reports only the current actor's jobs", () => {
    const all = [
      { jobId: "1", label: "l", actor: "a", refreshKeys: [] },
      { jobId: "2", label: "l", actor: "b", refreshKeys: [] },
    ];
    expect(jobsForActor(all, "a").map((job) => job.jobId)).toEqual(["1"]);
    expect(jobsForActor(all, null)).toEqual([]);
  });
  it("never reads an unknown status as done", () => {
    expect(backgroundJobToast("succeeded")?.tone).toBe("success");
    expect(backgroundJobToast("failed")?.tone).toBe("danger");
    expect(backgroundJobToast("cancelled")?.tone).toBe("info");
    expect(backgroundJobToast("running")).toBeNull();
    expect(backgroundJobToast(undefined)).toBeNull();
    expect(isTerminalJobStatus("failed")).toBe(true);
    expect(isTerminalJobStatus("queued")).toBe(false);
  });
});
