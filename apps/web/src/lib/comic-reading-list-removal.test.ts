import { afterEach, expect, it, vi } from "vitest";
import {
  comicRemovalActor,
  removeReviewedComicList,
  confirmComicListAbsent,
  reviewRetainedComicList,
} from "./comic-reading-list-removal.js";
import type { ComicReadingListSnapshot } from "./comic-reading-lists.js";

const session = {
  user: { id: "admin", username: "fixture", role: "admin" },
  expiresAt: "2099-01-01T00:00:00.000Z",
  mfaRequired: false,
  mfaVerifiedAt: null,
  stepUpExpiresAt: null,
  mfaEnrollmentRequired: false,
  mfaPolicy: "optional",
};
const snapshot: ComicReadingListSnapshot = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "Exact list",
  source: "manual",
  description: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-02T00:00:00.000Z",
  archivedAt: "2026-01-02T00:00:00.000Z",
  revision: "a".repeat(64),
  items: [],
};
const ack = { id: snapshot.id, deleted: true, previousRevision: snapshot.revision };
const response = (value: unknown, status = 200) =>
  new Response(status === 204 ? null : JSON.stringify(value), { status });
function fixture(
  overrides: {
    acknowledgement?: unknown;
    status?: number;
    current?: unknown;
    absentStatus?: number;
    actor?: unknown;
  } = {}
) {
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/auth/session")) return response(overrides.actor ?? session);
    if (url.endsWith("/operations/observe")) return response({ observe: false });
    if (init?.method === "DELETE")
      return response(overrides.acknowledgement ?? ack, overrides.status ?? 200);
    if (fetcher.mock.calls.some((call) => call[1]?.method === "DELETE"))
      return response(
        { code: "NOT_FOUND", message: "Reading list not found.", correlationId: "fixture" },
        overrides.absentStatus ?? 404
      );
    return response(overrides.current ?? snapshot);
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}
afterEach(() => vi.unstubAllGlobals());
it("accepts a verified MFA administrator without treating enrollment as an unverified challenge", async () => {
  const verified = {
    ...session,
    mfaRequired: true,
    mfaVerifiedAt: "2026-10-18T18:00:00.000Z",
    stepUpExpiresAt: "2026-10-18T18:15:00.000Z",
  };
  const fetcher = fixture({ actor: verified });
  await removeReviewedComicList(
    snapshot,
    snapshot.name,
    comicRemovalActor(verified),
    () => {},
    () => {}
  );
  expect(fetcher.mock.calls.filter((call) => call[1]?.method === "DELETE")).toHaveLength(1);
});
it("reopens a retained archived list only through a fresh read-only review", async () => {
  const changed = { ...snapshot, name: "Current retained list", revision: "c".repeat(64) };
  const fetcher = fixture({ current: changed });
  const current = await reviewRetainedComicList(snapshot.id, comicRemovalActor(session), () => {});
  expect(current.name).toBe(changed.name);
  expect(current.revision).toBe(changed.revision);
  expect(fetcher.mock.calls.filter((call) => call[1]?.method === "DELETE")).toHaveLength(0);
});
it("deletes exactly one reviewed archived list and confirms uncached absence under fresh authority", async () => {
  const fetcher = fixture();
  await removeReviewedComicList(
    snapshot,
    snapshot.name,
    comicRemovalActor(session),
    () => {},
    () => {}
  );
  const writes = fetcher.mock.calls.filter((call) => call[1]?.method === "DELETE");
  expect(writes).toHaveLength(1);
  expect(JSON.parse(writes[0]![1]!.body as string)).toEqual({
    expectedRevision: snapshot.revision,
    confirmationName: snapshot.name,
  });
  expect(
    fetcher.mock.calls
      .filter((call) => call[0].endsWith("/metadata"))
      .every((call) => call[1]?.cache === "no-store")
  ).toBe(true);
});
it.each([202, 204, 409, 500])("never retries or reports success from HTTP %s", async (status) => {
  const fetcher = fixture({ status });
  await expect(
    removeReviewedComicList(
      snapshot,
      snapshot.name,
      comicRemovalActor(session),
      () => {},
      () => {}
    )
  ).rejects.toThrow();
  expect(fetcher.mock.calls.filter((call) => call[1]?.method === "DELETE")).toHaveLength(1);
});
it.each([
  { ...ack, id: "another" },
  { ...ack, previousRevision: "b".repeat(64) },
  { ...ack, deleted: false },
  { ...ack, extra: true },
])("refuses an unbound or malformed acknowledgement %#", async (acknowledgement) => {
  const fetcher = fixture({ acknowledgement });
  await expect(
    removeReviewedComicList(
      snapshot,
      snapshot.name,
      comicRemovalActor(session),
      () => {},
      () => {}
    )
  ).rejects.toThrow();
  expect(fetcher.mock.calls.filter((call) => call[1]?.method === "DELETE")).toHaveLength(1);
});
it.each(["Exact list ", "exact list", ""])(
  "requires the unmodified exact name: %s",
  async (name) => {
    const fetcher = fixture();
    await expect(
      removeReviewedComicList(
        snapshot,
        name,
        comicRemovalActor(session),
        () => {},
        () => {}
      )
    ).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  }
);
it.each([
  { ...snapshot, archivedAt: null },
  { ...snapshot, revision: "b".repeat(64) },
])("refuses source drift before a request %#", async (current) => {
  const fetcher = fixture({ current });
  await expect(
    removeReviewedComicList(
      snapshot,
      snapshot.name,
      comicRemovalActor(session),
      () => {},
      () => {}
    )
  ).rejects.toThrow();
  expect(fetcher.mock.calls.filter((call) => call[1]?.method === "DELETE")).toHaveLength(0);
});
it("binds the session expiry, not just the administrator identity", async () => {
  const fetcher = fixture({ actor: { ...session, expiresAt: "2099-02-01T00:00:00.000Z" } });
  await expect(
    removeReviewedComicList(
      snapshot,
      snapshot.name,
      comicRemovalActor(session),
      () => {},
      () => {}
    )
  ).rejects.toThrow();
  expect(fetcher.mock.calls.filter((call) => call[1]?.method === "DELETE")).toHaveLength(0);
});
it("treats a still-visible list after a valid acknowledgement as unconfirmed", async () => {
  fixture({ absentStatus: 200 });
  await expect(
    removeReviewedComicList(
      snapshot,
      snapshot.name,
      comicRemovalActor(session),
      () => {},
      () => {}
    )
  ).rejects.toThrow();
});
it("read-only recovery never repeats a DELETE", async () => {
  const fetcher = vi.fn(async (url: string) =>
    response(
      url.endsWith("/auth/session")
        ? session
        : url.endsWith("/operations/observe")
          ? { observe: false }
          : { code: "NOT_FOUND", message: "Reading list not found.", correlationId: "fixture" },
      url.endsWith("/metadata") ? 404 : 200
    )
  );
  vi.stubGlobal("fetch", fetcher);
  await confirmComicListAbsent(snapshot.id, comicRemovalActor(session), () => {});
  expect(
    fetcher.mock.calls.every(
      (call) => call.length === 1 || !(call as unknown as [string, RequestInit])[1]?.method
    )
  ).toBe(true);
});
