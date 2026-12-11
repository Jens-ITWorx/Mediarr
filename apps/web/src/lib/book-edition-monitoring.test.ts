import { describe, expect, it } from "vitest";
import {
  bookEditionMonitoringAccess,
  createBookEditionMonitoringChange,
  isBookEditionMonitoringResponse,
  isCurrentBookEditionMonitoringChange,
  resolveBookEditionMonitoring,
  type BookEditionMonitoringAccessInput,
} from "./book-edition-monitoring.js";

const author = { identityId: "author-1", monitoring: { stored: true } };
const edition = {
  id: "edition-1",
  kind: "ebook",
  monitored: true,
  monitoring: { stored: true, work: true, author: true, effective: true },
};
const work = {
  identityId: "work-1",
  authorIdentityId: "author-1",
  monitoring: { stored: true, author: true, effective: true },
  editions: [edition],
};
const allowedInput: BookEditionMonitoringAccessInput = {
  sessionReady: true,
  isAdmin: true,
  observeReady: true,
  observe: false,
  detailReady: true,
  expectedWorkId: "work-1",
  work,
  author,
  edition,
};

describe("Book Edition monitoring", () => {
  it("resolves a consistent ebook snapshot and shows parent suppression", () => {
    expect(resolveBookEditionMonitoring(work, author, edition, "work-1")).toEqual({
      workId: "work-1",
      editionId: "edition-1",
      authorId: "author-1",
      stored: true,
      workStored: true,
      authorStored: true,
      effective: true,
      suppressedBy: [],
    });

    const workPausedEdition = {
      ...edition,
      monitoring: { stored: true, work: false, author: true, effective: false },
    };
    const workPaused = {
      ...work,
      monitoring: { stored: false, author: true, effective: false },
      editions: [workPausedEdition],
    };
    expect(resolveBookEditionMonitoring(workPaused, author, workPausedEdition, "work-1")).toEqual({
      workId: "work-1",
      editionId: "edition-1",
      authorId: "author-1",
      stored: true,
      workStored: false,
      authorStored: true,
      effective: false,
      suppressedBy: ["Work"],
    });
    const authorPaused = { ...author, monitoring: { stored: false } };
    const authorPausedWork = {
      ...work,
      monitoring: { stored: true, author: false, effective: false },
      editions: [
        { ...edition, monitoring: { stored: true, work: true, author: false, effective: false } },
      ],
    };
    expect(
      resolveBookEditionMonitoring(
        authorPausedWork,
        authorPaused,
        authorPausedWork.editions[0],
        "work-1"
      )?.suppressedBy
    ).toEqual(["Author"]);
  });

  it("fails closed for unknown kinds, wrong route identity, duplicate or inconsistent IDs and flags", () => {
    expect(
      resolveBookEditionMonitoring(work, author, { ...edition, kind: "audiobook" }, "work-1")
    ).toBeNull();
    expect(
      resolveBookEditionMonitoring(work, author, { ...edition, kind: "future-kind" }, "work-1")
    ).toBeNull();
    expect(resolveBookEditionMonitoring(work, author, edition, "work-2")).toBeNull();
    expect(
      resolveBookEditionMonitoring({ ...work, identityId: " " }, author, edition, "work-1")
    ).toBeNull();
    expect(
      resolveBookEditionMonitoring(
        { ...work, authorIdentityId: "author-2" },
        author,
        edition,
        "work-1"
      )
    ).toBeNull();
    expect(
      resolveBookEditionMonitoring(work, { ...author, identityId: "author-2" }, edition, "work-1")
    ).toBeNull();
    expect(resolveBookEditionMonitoring(work, null, edition, "work-1")).toBeNull();
    expect(
      resolveBookEditionMonitoring(work, author, { ...edition, id: " " }, "work-1")
    ).toBeNull();
    expect(
      resolveBookEditionMonitoring(work, author, { ...edition, monitored: false }, "work-1")
    ).toBeNull();
    expect(
      resolveBookEditionMonitoring(
        work,
        author,
        {
          ...edition,
          monitored: false,
          monitoring: { ...edition.monitoring, stored: false, effective: false },
        },
        "work-1"
      )
    ).toBeNull();
    expect(
      resolveBookEditionMonitoring(
        work,
        author,
        { ...edition, monitoring: { ...edition.monitoring, effective: false } },
        "work-1"
      )
    ).toBeNull();
    expect(
      resolveBookEditionMonitoring(
        { ...work, monitoring: { stored: true, author: false, effective: false } },
        author,
        edition,
        "work-1"
      )
    ).toBeNull();
    expect(
      resolveBookEditionMonitoring(
        { ...work, editions: [edition, { ...edition }] },
        author,
        edition,
        "work-1"
      )
    ).toBeNull();
  });

  it("allows writes only for a current admin session, known Observe state and valid ebook detail", () => {
    expect(bookEditionMonitoringAccess(allowedInput)).toEqual({ allowed: true });
    const refusals: [Partial<BookEditionMonitoringAccessInput>, string][] = [
      [{ sessionReady: false }, "session-unknown"],
      [{ isAdmin: false }, "admin-required"],
      [{ observeReady: false }, "observe-unknown"],
      [{ observe: undefined }, "observe-unknown"],
      [{ observe: true }, "observe-active"],
      [{ detailReady: false }, "detail-unknown"],
      [{ expectedWorkId: "work-2" }, "edition-unknown"],
      [{ edition: { ...edition, kind: "print-ref" } }, "edition-unknown"],
      [{ edition: { ...edition, kind: "unknown" } }, "edition-unknown"],
      [{ edition: { ...edition, monitoring: null } }, "edition-unknown"],
    ];
    for (const [override, reason] of refusals) {
      expect(bookEditionMonitoringAccess({ ...allowedInput, ...override })).toEqual({
        allowed: false,
        reason,
      });
    }
  });

  it("builds a strict parent-bound CAS witness and rejects stale edition or parent state", () => {
    const change = createBookEditionMonitoringChange(work, author, edition, "work-1", false);
    expect(change).toEqual({
      workId: "work-1",
      editionId: "edition-1",
      expectedMonitored: true,
      expectedWorkMonitored: true,
      expectedAuthorId: "author-1",
      expectedAuthorMonitored: true,
      monitored: false,
    });
    expect(createBookEditionMonitoringChange(work, author, edition, "work-1", true)).toBeNull();
    expect(isCurrentBookEditionMonitoringChange(work, author, edition, "work-1", change)).toBe(
      true
    );
    expect(
      isCurrentBookEditionMonitoringChange(
        { ...work, monitoring: { stored: false, author: true, effective: false } },
        author,
        edition,
        "work-1",
        change
      )
    ).toBe(false);
    expect(
      isCurrentBookEditionMonitoringChange(
        work,
        { ...author, identityId: "author-2" },
        edition,
        "work-1",
        change
      )
    ).toBe(false);
    expect(
      isCurrentBookEditionMonitoringChange(
        work,
        author,
        { ...edition, monitoring: { ...edition.monitoring, stored: false } },
        "work-1",
        change
      )
    ).toBe(false);
    expect(isCurrentBookEditionMonitoringChange(work, author, edition, "work-1", null)).toBe(false);
  });

  it("accepts only a complete response matching the reviewed child and parent truth", () => {
    const change = createBookEditionMonitoringChange(work, author, edition, "work-1", false)!;
    expect(
      isBookEditionMonitoringResponse(
        {
          ok: true,
          monitoring: { stored: false, work: true, author: true, effective: false },
        },
        change
      )
    ).toBe(true);
    expect(
      isBookEditionMonitoringResponse(
        { ok: true, monitoring: { stored: false, work: false, author: true, effective: false } },
        change
      )
    ).toBe(false);
    expect(
      isBookEditionMonitoringResponse(
        { ok: true, monitoring: { stored: false, work: true, author: true, effective: true } },
        change
      )
    ).toBe(false);
    expect(isBookEditionMonitoringResponse({ ok: true, monitoring: null }, change)).toBe(false);
    expect(isBookEditionMonitoringResponse({ ok: false, monitoring: change }, change)).toBe(false);
  });
});
