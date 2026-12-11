import { describe, expect, it } from "vitest";
import {
  bookWorkMonitoringAccess,
  createBookWorkMonitoringChange,
  isCurrentBookWorkMonitoringChange,
  resolveBookWorkMonitoring,
  type BookWorkMonitoringAccessInput,
} from "./book-work-monitoring.js";

const authorOn = {
  identityId: "author-1",
  name: "Synthetic Author",
  monitoring: { stored: true },
};

const workOn = {
  identityId: "work-1",
  authorIdentityId: "author-1",
  monitored: true,
  monitoring: { stored: true, author: true, effective: true },
};

const allowedInput: BookWorkMonitoringAccessInput = {
  sessionReady: true,
  isAdmin: true,
  observeReady: true,
  observe: false,
  detailReady: true,
  work: workOn,
  author: authorOn,
};

describe("Book Work monitoring", () => {
  it("uses only consistent stored/effective Work and Author projections", () => {
    expect(resolveBookWorkMonitoring(workOn, authorOn)).toEqual({
      workId: "work-1",
      authorId: "author-1",
      stored: true,
      authorStored: true,
      effective: true,
      parentSuppressed: false,
    });
    const parentPausedWork = {
      ...workOn,
      monitoring: { stored: true, author: false, effective: false },
    };
    const parentPausedAuthor = { ...authorOn, monitoring: { stored: false } };
    expect(resolveBookWorkMonitoring(parentPausedWork, parentPausedAuthor)).toEqual({
      workId: "work-1",
      authorId: "author-1",
      stored: true,
      authorStored: false,
      effective: false,
      parentSuppressed: true,
    });
    expect(resolveBookWorkMonitoring({ ...workOn, monitored: false }, authorOn)?.stored).toBe(true);
  });

  it("fails closed for absent, unknown, malformed or discordant Work/Author state", () => {
    expect(resolveBookWorkMonitoring(null, authorOn)).toBeNull();
    expect(resolveBookWorkMonitoring({ ...workOn, monitoring: undefined }, authorOn)).toBeNull();
    expect(resolveBookWorkMonitoring({ ...workOn, monitoring: null }, authorOn)).toBeNull();
    expect(
      resolveBookWorkMonitoring(
        { ...workOn, monitoring: { stored: 1, author: true, effective: true } },
        authorOn
      )
    ).toBeNull();
    expect(
      resolveBookWorkMonitoring(
        { ...workOn, monitoring: { stored: true, author: true, effective: false } },
        authorOn
      )
    ).toBeNull();
    expect(resolveBookWorkMonitoring(workOn, null)).toBeNull();
    expect(
      resolveBookWorkMonitoring(workOn, { ...authorOn, monitoring: { stored: null } })
    ).toBeNull();
    expect(
      resolveBookWorkMonitoring({ ...workOn, authorIdentityId: "author-2" }, authorOn)
    ).toBeNull();
    expect(
      resolveBookWorkMonitoring(
        { ...workOn, monitoring: { stored: true, author: false, effective: false } },
        authorOn
      )
    ).toBeNull();
  });

  it("requires current administrator, Observe, detail and consistent parent state", () => {
    expect(bookWorkMonitoringAccess(allowedInput)).toEqual({ allowed: true });
    const refusals: [Partial<BookWorkMonitoringAccessInput>, string][] = [
      [{ sessionReady: false }, "session-unknown"],
      [{ isAdmin: false }, "admin-required"],
      [{ observeReady: false }, "observe-unknown"],
      [{ observe: undefined }, "observe-unknown"],
      [{ observe: true }, "observe-active"],
      [{ detailReady: false }, "detail-unknown"],
      [{ work: { ...workOn, monitoring: null } }, "work-unknown"],
      [{ author: { ...authorOn, monitoring: { stored: null } } }, "work-unknown"],
    ];
    for (const [override, reason] of refusals) {
      expect(bookWorkMonitoringAccess({ ...allowedInput, ...override })).toEqual({
        allowed: false,
        reason,
      });
    }
  });

  it("builds an exact Work plus Author witness and rejects stale reviews", () => {
    const change = createBookWorkMonitoringChange(workOn, authorOn, false);
    expect(change).toEqual({
      workId: "work-1",
      expectedMonitored: true,
      expectedAuthorId: "author-1",
      expectedAuthorMonitored: true,
      monitored: false,
    });
    expect(createBookWorkMonitoringChange(workOn, authorOn, true)).toBeNull();
    expect(isCurrentBookWorkMonitoringChange(workOn, authorOn, change)).toBe(true);
    expect(
      isCurrentBookWorkMonitoringChange(
        { ...workOn, monitoring: { stored: false, author: true, effective: false } },
        authorOn,
        change
      )
    ).toBe(false);
    expect(
      isCurrentBookWorkMonitoringChange(workOn, { ...authorOn, identityId: "author-2" }, change)
    ).toBe(false);
    expect(
      isCurrentBookWorkMonitoringChange(
        workOn,
        { ...authorOn, monitoring: { stored: false } },
        change
      )
    ).toBe(false);
    expect(isCurrentBookWorkMonitoringChange(workOn, authorOn, null)).toBe(false);
  });
});
