import { describe, expect, it, vi } from "vitest";
import { runWantedBulkSearch } from "./wanted-bulk-search.js";

const targets = Array.from({ length: 3 }, (_, i) => ({
  resourceRef: `movie:${i}`,
  title: `Movie ${i}`,
}));
function result(kind: "sent" | "deferred" | "none" | "failed") {
  return {
    grabbed: kind === "sent",
    perSlot: [
      {
        slot: "default",
        result: {
          grabbed: kind === "sent",
          reason:
            kind === "sent" ? null : kind === "failed" ? "grab failed" : "no acceptable candidate",
          attemptId: "attempt",
          snapshotId: "snapshot",
          grabId: kind === "sent" ? "grab" : null,
          ...(kind === "deferred" ? { pendingUntil: "2099-01-01T00:00:00Z" } : {}),
        },
      },
    ],
  };
}
describe("Wanted sequential acquisition", () => {
  it("uses durable slot evidence and retains delayed work separately from no match", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce(result("sent"))
      .mockResolvedValueOnce(result("deferred"))
      .mockResolvedValueOnce(result("none"));
    const progress = vi.fn();
    const value = await runWantedBulkSearch(targets, send, () => true, progress);
    expect(value).toMatchObject({
      requested: 3,
      completed: 3,
      grabbed: 1,
      deferred: 1,
      noMatch: 1,
      failed: 0,
      remaining: [],
    });
    expect(progress.mock.calls.map(([v]) => v.completed)).toEqual([1, 2, 3]);
  });
  it("never treats malformed aggregate success or HTTP-200 refusal as a match result", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ grabbed: true })
      .mockResolvedValueOnce(result("failed"));
    const value = await runWantedBulkSearch(targets.slice(0, 2), send, () => true);
    expect(value).toMatchObject({ grabbed: 0, noMatch: 0, failed: 2 });
    expect(value.failures).toHaveLength(2);
    expect(value.retryable).toEqual([targets[1]]);
  });
  it("retains proved sends on partial failure without automatically reselecting them", async () => {
    const mixed = result("sent");
    mixed.perSlot.push({ ...result("failed").perSlot[0]!, slot: "uhd" });
    const value = await runWantedBulkSearch(
      targets.slice(0, 1),
      async () => mixed,
      () => true
    );
    expect(value).toMatchObject({ grabbed: 1, failed: 1, retryable: [] });
  });
  it("does not reselect a scheduled slot alongside a failed slot", async () => {
    const mixed = result("deferred");
    mixed.perSlot.push({ ...result("failed").perSlot[0]!, slot: "uhd" });
    const value = await runWantedBulkSearch(
      targets.slice(0, 1),
      async () => mixed,
      () => true
    );
    expect(value).toMatchObject({ deferred: 1, failed: 1, retryable: [] });
  });
  it("stops before the next dispatch and preserves the result of an already sent request", async () => {
    let allowed = true;
    const send = vi.fn(async () => {
      allowed = false;
      return result("sent");
    });
    const value = await runWantedBulkSearch(targets, send, () => allowed);
    expect(send).toHaveBeenCalledTimes(1);
    expect(value).toMatchObject({ completed: 1, grabbed: 1, remaining: targets.slice(1) });
  });
  it("checks authority again before every dispatch, including the first", async () => {
    const send = vi.fn();
    const value = await runWantedBulkSearch(targets, send, () => false);
    expect(send).not.toHaveBeenCalled();
    expect(value.remaining).toEqual(targets);
  });
  it("continues after an ambiguous request failure without selecting it for blind retry", async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error("Unavailable"))
      .mockResolvedValueOnce(result("none"));
    const value = await runWantedBulkSearch(targets.slice(0, 2), send, () => true);
    expect(value).toMatchObject({ completed: 2, noMatch: 1, failed: 1, retryable: [] });
  });
  it("deduplicates targets and caps one run at 25 sequential requests", async () => {
    let inFlight = 0;
    const send = vi.fn(async () => {
      expect(++inFlight).toBe(1);
      await Promise.resolve();
      inFlight--;
      return result("none");
    });
    const many = Array.from({ length: 40 }, (_, i) => ({
      resourceRef: `movie:${i}`,
      title: String(i),
    }));
    const value = await runWantedBulkSearch([many[0]!, ...many], send, () => true);
    expect(send).toHaveBeenCalledTimes(25);
    expect(value.requested).toBe(25);
  });
});

it.each([
  { grabbed: false, perSlot: [{ result: { grabbed: false, reason: "refused", grabId: null } }] },
  {
    grabbed: false,
    perSlot: [
      { slot: "hd", result: { grabbed: false, reason: "refused", grabId: "contradictory-grab" } },
    ],
  },
  { grabbed: false, perSlot: [{ slot: "hd", result: { grabbed: false, reason: "refused" } }] },
])("never reselects malformed or contradictory unsent evidence: %j", async (response) => {
  const value = await runWantedBulkSearch(
    targets.slice(0, 1),
    async () => response,
    () => true
  );
  expect(value.retryable).toEqual([]);
});
