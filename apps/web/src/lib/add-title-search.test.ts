import { describe, expect, it, vi } from "vitest";
import { addTitleResourceRef, runAddTitleFollowUp } from "./add-title-search.js";

function acquisitionResult(
  overrides: {
    grabbed?: boolean;
    reason?: string | null;
    attemptId?: string | null;
    snapshotId?: string | null;
    grabId?: string | null;
    pendingUntil?: string;
  } = {}
) {
  const result = {
    grabbed: false,
    reason: "no acceptable candidate",
    attemptId: "synthetic-attempt",
    snapshotId: "synthetic-decision",
    grabId: null as string | null,
    winnerTitle: null,
    ...overrides,
  };
  return { grabbed: result.grabbed, perSlot: [{ slot: "hd", result }] };
}

describe("add title follow-up search", () => {
  it("keeps plain Add side-effect free", async () => {
    const request = vi.fn(async () => ({ grabbed: true }));
    await expect(
      runAddTitleFollowUp({ searchAfterAdd: false, domain: "movie", id: "movie-id", request })
    ).resolves.toEqual({ status: "not_requested" });
    expect(request).not.toHaveBeenCalled();
  });

  it("uses the durable added identity for Add & Search", async () => {
    const request = vi.fn(async () =>
      acquisitionResult({ grabbed: true, grabId: "synthetic-grab", reason: null })
    );
    await expect(
      runAddTitleFollowUp({ searchAfterAdd: true, domain: "movie", id: "movie-id", request })
    ).resolves.toEqual({ status: "grabbed" });
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith("movie:movie-id");
  });

  it("does not claim Series search without durable registration evidence", async () => {
    const request = vi.fn(async () => acquisitionResult());
    await expect(
      runAddTitleFollowUp({ searchAfterAdd: true, domain: "series", id: "series-id", request })
    ).resolves.toEqual({
      status: "failed",
      message: "Series search registration was not confirmed",
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("uses the independently committed Series follow-up without an item-wide acquisition call", async () => {
    const request = vi.fn(async () => acquisitionResult());
    await expect(
      runAddTitleFollowUp({
        searchAfterAdd: true,
        domain: "series",
        id: "series-id",
        request,
        seriesSearch: { status: "scheduled", requestId: "durable-request", state: "pending" },
      })
    ).resolves.toEqual({
      status: "series_registered",
      requestId: "durable-request",
      state: "pending",
    });
    expect(request).not.toHaveBeenCalled();
  });

  it.each(["denied", "failed"])(
    "keeps %s follow-up separate from successful Add",
    async (status) => {
      await expect(
        runAddTitleFollowUp({
          searchAfterAdd: true,
          domain: "series",
          id: "series-id",
          request: async () => acquisitionResult(),
          seriesSearch: { status, reason: "Synthetic refusal" },
        })
      ).resolves.toEqual({ status: "failed", message: "Synthetic refusal" });
    }
  );

  it("keeps ordinary Series Add side-effect free", async () => {
    const request = vi.fn(async () => acquisitionResult());
    await expect(
      runAddTitleFollowUp({ searchAfterAdd: false, domain: "series", id: "series-id", request })
    ).resolves.toEqual({ status: "not_requested" });
    expect(request).not.toHaveBeenCalled();
  });

  it("reports a completed search without a grab separately", async () => {
    const request = vi.fn(async () => acquisitionResult());
    await expect(
      runAddTitleFollowUp({ searchAfterAdd: true, domain: "movie", id: "movie-id", request })
    ).resolves.toEqual({ status: "no_match" });
  });

  it.each([
    ["grab failed", "synthetic-attempt", "synthetic-decision"],
    ["unknown resource", null, null],
    ["acquisition blocked: Observe mode", null, null],
  ])("retains HTTP 200 per-slot refusal: %s", async (reason, attemptId, snapshotId) => {
    const request = vi.fn(async () => acquisitionResult({ reason, attemptId, snapshotId }));
    await expect(
      runAddTitleFollowUp({ searchAfterAdd: true, domain: "movie", id: "movie-id", request })
    ).resolves.toEqual({ status: "failed", message: `hd: ${reason}` });
    expect(request).toHaveBeenCalledOnce();
  });

  it("reports policy deferral instead of completed no-match", async () => {
    const pendingUntil = "2026-10-09T10:00:00.000Z";
    const request = vi.fn(async () => acquisitionResult({ pendingUntil }));
    await expect(
      runAddTitleFollowUp({ searchAfterAdd: true, domain: "movie", id: "movie-id", request })
    ).resolves.toEqual({ status: "deferred", pendingUntil });
  });

  it.each([
    { grabbed: false },
    { grabbed: true },
    { grabbed: false, perSlot: [] },
    acquisitionResult({ attemptId: null, snapshotId: null }),
    acquisitionResult({ grabbed: true, grabId: null, reason: null }),
    acquisitionResult({ pendingUntil: "not-a-date" }),
  ])("does not report successful search without durable result evidence: %j", async (response) => {
    const request = vi.fn(async () => response);
    await expect(
      runAddTitleFollowUp({ searchAfterAdd: true, domain: "movie", id: "movie-id", request })
    ).resolves.toMatchObject({
      status: "failed",
      message: expect.stringContaining("result evidence"),
    });
    expect(request).toHaveBeenCalledOnce();
  });

  it("retains a failed slot even when another slot was grabbed", async () => {
    const grabbed = acquisitionResult({ grabbed: true, grabId: "synthetic-grab", reason: null });
    const failed = acquisitionResult({ reason: "grab failed" });
    const request = vi.fn(async () => ({
      grabbed: true,
      perSlot: [grabbed.perSlot[0], { ...failed.perSlot[0], slot: "uhd" }],
    }));
    await expect(
      runAddTitleFollowUp({ searchAfterAdd: true, domain: "movie", id: "movie-id", request })
    ).resolves.toEqual({ status: "failed", message: "uhd: grab failed", grabbed: true });
  });

  it.each([false, true])(
    "retains scheduled work alongside failure (another slot grabbed: %s)",
    async (grabbed) => {
      const pendingUntil = "2026-10-09T10:00:00.000Z";
      const deferred = acquisitionResult({ pendingUntil });
      const failed = acquisitionResult({ reason: "grab failed" });
      const successful = acquisitionResult({
        grabbed: true,
        grabId: "synthetic-grab",
        reason: null,
      });
      const request = vi.fn(async () => ({
        grabbed,
        perSlot: [
          deferred.perSlot[0],
          { ...failed.perSlot[0], slot: "uhd" },
          ...(grabbed ? [{ ...successful.perSlot[0], slot: "sd" }] : []),
        ],
      }));
      await expect(
        runAddTitleFollowUp({ searchAfterAdd: true, domain: "movie", id: "movie-id", request })
      ).resolves.toEqual({
        status: "failed",
        message: "uhd: grab failed",
        pendingUntil,
        ...(grabbed ? { grabbed: true } : {}),
      });
      expect(request).toHaveBeenCalledOnce();
      expect(request).toHaveBeenCalledWith("movie:movie-id");
    }
  );

  it("retains the earliest scheduled deadline when a different slot fails first", async () => {
    const pendingUntil = "2026-10-09T10:00:00.000Z";
    const failed = acquisitionResult({ reason: "grab failed" });
    const later = acquisitionResult({ pendingUntil: "2026-10-10T10:00:00.000Z" });
    const earlier = acquisitionResult({ pendingUntil });
    const request = vi.fn(async () => ({
      grabbed: false,
      perSlot: [
        { ...failed.perSlot[0], slot: "uhd" },
        later.perSlot[0],
        { ...earlier.perSlot[0], slot: "sd" },
      ],
    }));
    await expect(
      runAddTitleFollowUp({ searchAfterAdd: true, domain: "movie", id: "movie-id", request })
    ).resolves.toEqual({ status: "failed", message: "uhd: grab failed", pendingUntil });
    expect(request).toHaveBeenCalledOnce();
  });

  it("keeps a follow-up search failure separate from the successful Add", async () => {
    const request = vi.fn(async () => {
      throw new Error("indexers unavailable");
    });
    await expect(
      runAddTitleFollowUp({ searchAfterAdd: true, domain: "movie", id: "movie-id", request })
    ).resolves.toEqual({ status: "failed", message: "indexers unavailable" });
  });

  it.each([true, false])(
    "preserves proved sibling facts with a malformed slot first: %s",
    async (malformedFirst) => {
      const pendingUntil = "2026-10-09T10:00:00.000Z";
      const grabbed = acquisitionResult({ grabbed: true, grabId: "synthetic-grab", reason: null });
      const deferred = acquisitionResult({ pendingUntil });
      const failed = acquisitionResult({ reason: "grab failed" });
      const slots = [
        grabbed.perSlot[0],
        { ...deferred.perSlot[0], slot: "sd" },
        { ...failed.perSlot[0], slot: "uhd" },
      ];
      const request = vi.fn(async () => ({
        grabbed: true,
        perSlot: malformedFirst ? [null, ...slots] : [...slots, null],
      }));
      const outcome = await runAddTitleFollowUp({
        searchAfterAdd: true,
        domain: "movie",
        id: "movie-id",
        request,
      });
      expect(outcome).toMatchObject({
        status: "failed",
        grabbed: true,
        pendingUntil,
        message: expect.stringContaining("uhd: grab failed"),
      });
      expect(outcome).toMatchObject({
        message: expect.stringContaining("incomplete result evidence"),
      });
      expect(request).toHaveBeenCalledOnce();
    }
  );

  it("refuses an empty durable identity", () => {
    expect(() => addTitleResourceRef("movie", " ")).toThrow("Added title identity is missing");
  });
});
