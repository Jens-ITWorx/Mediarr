import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { SeriesOptionsSnapshot } from "@mediarr/contracts";
import {
  buildSaveSeriesOptionsRequest,
  createSeriesOptionsDraft,
  isMatchingSeriesOptionsAcknowledgment,
  isSeriesOptionsSnapshot,
  refreshSeriesOptionsRelatedQueries,
  seriesOptionsRecoveryState,
  seriesOptionsRefreshTargets,
  SeriesOptionsDraftError,
} from "./edit-series-options.js";

const identityId = "10000000-0000-4000-8000-000000000002";
const revision = "a".repeat(64);
const nextRevision = "b".repeat(64);

const defaultSnapshot: SeriesOptionsSnapshot = {
  domain: "series",
  identityId,
  revision,
  policyState: "default",
  seriesType: "standard",
  storedMonitorMode: null,
  editable: true,
};

const optionsSnapshot: SeriesOptionsSnapshot = {
  ...defaultSnapshot,
  policyState: "options",
  seriesType: "anime",
  storedMonitorMode: "future",
};

describe("Edit Series options", () => {
  it("accepts default and explicit options snapshots without treating an unset monitor preference as All", () => {
    expect(isSeriesOptionsSnapshot(defaultSnapshot, identityId)).toBe(true);
    expect(
      isSeriesOptionsSnapshot({ ...defaultSnapshot, storedMonitorMode: "all" }, identityId)
    ).toBe(false);
    expect(createSeriesOptionsDraft(defaultSnapshot)).toEqual({ seriesType: "standard" });
    expect(isSeriesOptionsSnapshot(optionsSnapshot, identityId)).toBe(true);
    expect(optionsSnapshot.storedMonitorMode).toBe("future");
    expect(isSeriesOptionsSnapshot({ ...defaultSnapshot, seriesType: "daily" }, identityId)).toBe(
      false
    );
    expect(isSeriesOptionsSnapshot({ ...optionsSnapshot, seriesType: null }, identityId)).toBe(
      false
    );
    expect(
      isSeriesOptionsSnapshot({ ...optionsSnapshot, storedMonitorMode: "All" }, identityId)
    ).toBe(false);
  });

  it("refuses legacy or invalid classifications rather than inventing an editable baseline", () => {
    for (const policyState of ["legacy", "invalid"] as const) {
      const unreadable = {
        ...defaultSnapshot,
        policyState,
        seriesType: null,
        storedMonitorMode: null,
        editable: false,
      } satisfies SeriesOptionsSnapshot;
      expect(isSeriesOptionsSnapshot(unreadable, identityId)).toBe(true);
      expect(() => createSeriesOptionsDraft(unreadable)).toThrow(SeriesOptionsDraftError);
      expect(isSeriesOptionsSnapshot({ ...unreadable, editable: true }, identityId)).toBe(false);
      expect(isSeriesOptionsSnapshot({ ...unreadable, storedMonitorMode: "all" }, identityId)).toBe(
        false
      );
    }
    expect(isSeriesOptionsSnapshot({ ...defaultSnapshot, identityId: "other" }, identityId)).toBe(
      false
    );
    expect(isSeriesOptionsSnapshot({ ...defaultSnapshot, revision: "short" }, identityId)).toBe(
      false
    );
  });

  it("sends only the changed series type with the pinned revision and blocks no-op writes", () => {
    expect(buildSaveSeriesOptionsRequest(defaultSnapshot, { seriesType: "daily" })).toEqual({
      expectedRevision: revision,
      seriesType: "daily",
    });
    expect(() =>
      buildSaveSeriesOptionsRequest(defaultSnapshot, { seriesType: "standard" })
    ).toThrow("noChanges");
    expect(() =>
      buildSaveSeriesOptionsRequest(optionsSnapshot, { seriesType: "unexpected" as never })
    ).toThrow("invalidType");
    expect(() =>
      buildSaveSeriesOptionsRequest(
        { ...defaultSnapshot, editable: false },
        { seriesType: "daily" }
      )
    ).toThrow("notEditable");
  });

  it("sends a season-folder change on its own and checks it in the acknowledgment", () => {
    const snapshot = { ...defaultSnapshot, seasonFolder: true };
    const draft = createSeriesOptionsDraft(snapshot);
    expect(draft).toEqual({ seriesType: "standard", seasonFolder: true });
    expect(() => buildSaveSeriesOptionsRequest(snapshot, draft)).toThrow("noChanges");
    const request = buildSaveSeriesOptionsRequest(snapshot, { ...draft, seasonFolder: false });
    expect(request).toEqual({ expectedRevision: revision, seriesType: "standard", seasonFolder: false });
    const ack = { ...snapshot, policyState: "options" as const, revision: nextRevision, seasonFolder: false };
    expect(isMatchingSeriesOptionsAcknowledgment(ack, identityId, snapshot, request)).toBe(true);
    expect(isMatchingSeriesOptionsAcknowledgment({ ...ack, seasonFolder: true }, identityId, snapshot, request)).toBe(false);
    expect(isSeriesOptionsSnapshot({ ...snapshot, seasonFolder: "no" }, identityId)).toBe(false);
  });

  it("sends a monitor-only change and a combined type and monitor change", () => {
    expect(
      buildSaveSeriesOptionsRequest(defaultSnapshot, {
        seriesType: "standard",
        storedMonitorMode: "all",
      })
    ).toEqual({
      expectedRevision: revision,
      seriesType: "standard",
      storedMonitorMode: "all",
    });

    expect(
      buildSaveSeriesOptionsRequest(optionsSnapshot, {
        seriesType: "daily",
        storedMonitorMode: "none",
      })
    ).toEqual({
      expectedRevision: revision,
      seriesType: "daily",
      storedMonitorMode: "none",
    });
  });

  it("omits an unchanged preference and never invents All for an unspecified baseline", () => {
    expect(createSeriesOptionsDraft(defaultSnapshot)).toEqual({ seriesType: "standard" });
    expect(buildSaveSeriesOptionsRequest(defaultSnapshot, { seriesType: "daily" })).toEqual({
      expectedRevision: revision,
      seriesType: "daily",
    });

    expect(createSeriesOptionsDraft(optionsSnapshot)).toEqual({
      seriesType: "anime",
      storedMonitorMode: "future",
    });
    expect(
      buildSaveSeriesOptionsRequest(optionsSnapshot, {
        seriesType: "daily",
        storedMonitorMode: "future",
      })
    ).toEqual({ expectedRevision: revision, seriesType: "daily" });
  });

  it("rejects an unknown or unspecified monitor mode and blocks a mode-only no-op", () => {
    for (const storedMonitorMode of ["unknown", null]) {
      expect(() =>
        buildSaveSeriesOptionsRequest(defaultSnapshot, {
          seriesType: "standard",
          storedMonitorMode: storedMonitorMode as never,
        })
      ).toThrow("invalidMonitorMode");
    }
    expect(() =>
      buildSaveSeriesOptionsRequest(optionsSnapshot, {
        seriesType: "anime",
        storedMonitorMode: "future",
      })
    ).toThrow("noChanges");
  });

  it("accepts only a matching changed acknowledgment that preserves the stored monitor preference", () => {
    const request = buildSaveSeriesOptionsRequest(optionsSnapshot, { seriesType: "daily" });
    const acknowledgment: SeriesOptionsSnapshot = {
      ...optionsSnapshot,
      revision: nextRevision,
      seriesType: "daily",
    };
    expect(
      isMatchingSeriesOptionsAcknowledgment(acknowledgment, identityId, optionsSnapshot, request)
    ).toBe(true);
    for (const wrong of [
      { ...acknowledgment, identityId: "other" },
      { ...acknowledgment, editable: false },
      { ...acknowledgment, policyState: "legacy" as const, seriesType: null, editable: false },
      { ...acknowledgment, seriesType: "standard" as const },
      { ...acknowledgment, storedMonitorMode: "none" as const },
      { ...acknowledgment, revision },
    ]) {
      expect(
        isMatchingSeriesOptionsAcknowledgment(wrong, identityId, optionsSnapshot, request)
      ).toBe(false);
    }
  });

  it("accepts mode-only acknowledgments with the changed preference and changed revision", () => {
    const request = buildSaveSeriesOptionsRequest(optionsSnapshot, {
      seriesType: "anime",
      storedMonitorMode: "none",
    });
    const acknowledgment: SeriesOptionsSnapshot = {
      ...optionsSnapshot,
      revision: nextRevision,
      storedMonitorMode: "none",
    };
    expect(
      isMatchingSeriesOptionsAcknowledgment(acknowledgment, identityId, optionsSnapshot, request)
    ).toBe(true);
    expect(
      isMatchingSeriesOptionsAcknowledgment(
        { ...acknowledgment, storedMonitorMode: "future" },
        identityId,
        optionsSnapshot,
        request
      )
    ).toBe(false);
    expect(
      isMatchingSeriesOptionsAcknowledgment(
        { ...acknowledgment, revision },
        identityId,
        optionsSnapshot,
        request
      )
    ).toBe(false);
  });

  it("requires a reload after stale or missing state but leaves ordinary failures retryable", () => {
    expect(seriesOptionsRecoveryState(409)).toBe("reload");
    expect(seriesOptionsRecoveryState(404)).toBe("reload");
    expect(seriesOptionsRecoveryState(400)).toBe("ready");
    expect(seriesOptionsRecoveryState(503)).toBe("ready");
    expect(seriesOptionsRecoveryState(undefined)).toBe("ready");
  });

  it("targets the exact detail and overview plus every paged Series list and recent Series view", () => {
    expect(seriesOptionsRefreshTargets(identityId)).toEqual([
      { queryKey: ["series", identityId], exact: true },
      { queryKey: ["library-series-options", identityId, "hero"], exact: false },
      { queryKey: ["series", "overview"], exact: true },
      { queryKey: ["series", "list"], exact: false },
      { queryKey: ["home", "recent-series"], exact: false },
    ]);
  });

  it("awaits active list/detail refetches and reports an active detail failure", async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
      },
    });
    client.setQueryData(["session"], { user: { id: "current-actor", role: "admin" }, features: { adult: false } });
    client.setQueryData(["home", "recent-series", "old-actor", true], { private: true });
    const observers: QueryObserver<unknown>[] = [];
    let failDetail = false;
    let nextValue = 0;
    const activeKeys = [
      ["series", identityId],
      ["series", "overview"],
      ["series", "list", "q=space&sort=year"],
      ["home", "recent-series", "current-actor", false],
    ] as const;
    const attach = async (queryKey: readonly unknown[]) => {
      const observer = new QueryObserver<unknown>(client, {
        queryKey,
        queryFn: async () => {
          if (queryKey[0] === "series" && queryKey[1] === identityId && failDetail) {
            throw new Error("detail refresh unavailable");
          }
          return { refresh: ++nextValue };
        },
      });
      observers.push(observer);
      const unsubscribe = observer.subscribe(() => undefined);
      await observer.refetch();
      return unsubscribe;
    };
    const detach = await Promise.all(activeKeys.map(attach));
    const detail = client.getQueryState(["series", identityId]);
    const list = client.getQueryState(["series", "list", "q=space&sort=year"]);
    expect(detail?.dataUpdateCount).toBeGreaterThan(0);
    expect(list?.dataUpdateCount).toBeGreaterThan(0);

    await refreshSeriesOptionsRelatedQueries(client, identityId);
    expect(client.getQueryState(["series", identityId])?.dataUpdateCount).toBeGreaterThan(
      detail?.dataUpdateCount ?? 0
    );
    expect(
      client.getQueryState(["series", "list", "q=space&sort=year"])?.dataUpdateCount
    ).toBeGreaterThan(list?.dataUpdateCount ?? 0);

    expect(client.getQueryState(["home", "recent-series", "current-actor", false])?.dataUpdateCount).toBeGreaterThan(1);
    expect(client.getQueryState(["home", "recent-series", "old-actor", true])?.isInvalidated).toBe(false);
    failDetail = true;
    await expect(refreshSeriesOptionsRelatedQueries(client, identityId)).rejects.toThrow(
      "detail refresh unavailable"
    );
    detach.forEach((unsubscribe) => unsubscribe());
    observers.forEach((observer) => observer.destroy());
    client.clear();
  });
});
