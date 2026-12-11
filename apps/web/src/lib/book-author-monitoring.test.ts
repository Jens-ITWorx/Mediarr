import { describe, expect, it } from "vitest";
import {
  bookAuthorMonitoringAccess,
  isCurrentBookAuthorMonitoringChange,
  createBookAuthorMonitoringChange,
  resolveBookAuthorMonitoring,
  type BookAuthorMonitoringAccessInput,
} from "./book-author-monitoring.js";

const authorOn = {
  identityId: "author-1",
  name: "Synthetic Author",
  monitoring: { stored: true },
};

const allowedInput: BookAuthorMonitoringAccessInput = {
  sessionReady: true,
  isAdmin: true,
  observeReady: true,
  observe: false,
  detailReady: true,
  author: authorOn,
};

describe("Book Author monitoring", () => {
  it("resolves only a fetched Author with a known stored preference", () => {
    expect(resolveBookAuthorMonitoring(authorOn)).toEqual({
      authorId: "author-1",
      stored: true,
    });
    expect(resolveBookAuthorMonitoring({ ...authorOn, monitoring: { stored: false } })).toEqual({
      authorId: "author-1",
      stored: false,
    });
    expect(resolveBookAuthorMonitoring(null)).toBeNull();
    expect(resolveBookAuthorMonitoring({ ...authorOn, monitoring: undefined })).toBeNull();
    expect(resolveBookAuthorMonitoring({ ...authorOn, monitoring: { stored: null } })).toBeNull();
    expect(resolveBookAuthorMonitoring({ ...authorOn, monitoring: { stored: 1 } })).toBeNull();
    expect(resolveBookAuthorMonitoring({ ...authorOn, identityId: " " })).toBeNull();
  });

  it("admits edits only for a fresh admin, known Observe state, loaded Work and known Author", () => {
    expect(bookAuthorMonitoringAccess(allowedInput)).toEqual({ allowed: true });
    const refusals: [Partial<BookAuthorMonitoringAccessInput>, string][] = [
      [{ sessionReady: false }, "session-unknown"],
      [{ isAdmin: false }, "admin-required"],
      [{ observeReady: false }, "observe-unknown"],
      [{ observe: undefined }, "observe-unknown"],
      [{ observe: true }, "observe-active"],
      [{ detailReady: false }, "detail-unknown"],
      [{ author: { ...authorOn, monitoring: null } }, "author-unknown"],
    ];

    for (const [override, reason] of refusals) {
      expect(bookAuthorMonitoringAccess({ ...allowedInput, ...override })).toEqual({
        allowed: false,
        reason,
      });
    }
  });

  it("builds a write from the reviewed Author identity and stored flag only", () => {
    const reviewedChange = createBookAuthorMonitoringChange(authorOn, false);
    expect(reviewedChange).toEqual({
      authorId: "author-1",
      expectedMonitored: true,
      monitored: false,
    });
    expect(
      createBookAuthorMonitoringChange({ ...authorOn, monitoring: { stored: false } }, true)
    ).toEqual({ authorId: "author-1", expectedMonitored: false, monitored: true });
    expect(createBookAuthorMonitoringChange(authorOn, true)).toBeNull();
    expect(
      createBookAuthorMonitoringChange({ ...authorOn, monitoring: { stored: null } }, false)
    ).toBeNull();
    expect(isCurrentBookAuthorMonitoringChange(authorOn, reviewedChange)).toBe(true);
    expect(
      isCurrentBookAuthorMonitoringChange({ ...authorOn, identityId: "author-2" }, reviewedChange)
    ).toBe(false);
    expect(
      isCurrentBookAuthorMonitoringChange(
        { ...authorOn, monitoring: { stored: false } },
        reviewedChange
      )
    ).toBe(false);
    expect(isCurrentBookAuthorMonitoringChange(authorOn, null)).toBe(false);
  });
});
