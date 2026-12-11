import { expect, it } from "vitest";
import {
  isReadingBindingSaved,
  readReadingBinding,
  readReadingConnections,
  readReadingProgress,
  validReadingItemId,
} from "./reading-progress.js";
const id = "11111111-2222-4333-8444-555555555555",
  file = "22222222-2222-4333-8444-555555555555",
  parent = "33333333-2222-4333-8444-555555555555";
export const readingConnection = { id, kind: "komga" as const, name: "Household" },
  readingTarget = {
    domain: "book" as const,
    identityId: id,
    parentId: parent,
    fileAssetId: file,
    title: "Book",
  };
export function readingFacts() {
  return {
    integrationId: id,
    fileAssetId: file,
    reasonCode: null,
    source: { domain: "book", identityId: id, parentId: parent },
    connection: { kind: "komga", name: "Household" },
    progress: {
      state: "read",
      pagesRead: null,
      pagesTotal: null,
      observedAt: "2026-11-16T10:00:00.000Z",
      providerUpdatedAt: null,
    },
  };
}
it("binds current progress to the exact file, parent, edition and selected provider", () => {
  const value = readingFacts();
  expect(readReadingProgress(value, readingConnection, readingTarget)).not.toBeNull();
  for (const changed of [
    { ...value, fileAssetId: parent },
    { ...value, integrationId: parent },
    { ...value, source: { ...value.source, identityId: parent } },
    { ...value, source: { ...value.source, parentId: id } },
    { ...value, connection: { kind: "kavita", name: "Other" } },
    { ...value, source: null },
  ])
    expect(readReadingProgress(changed, readingConnection, readingTarget)).toBeNull();
});
it("keeps unknown progress unknown and accepts provider completion without invented page counts", () => {
  const value = readingFacts();
  expect(
    readReadingProgress(
      {
        ...value,
        source: null,
        reasonCode: "binding-required",
        progress: { ...value.progress, state: "unknown" },
      },
      readingConnection,
      readingTarget
    )?.progress.state
  ).toBe("unknown");
  expect(
    readReadingProgress(
      {
        ...value,
        progress: { ...value.progress, state: "reading", pagesRead: 101, pagesTotal: 100 },
      },
      readingConnection,
      readingTarget
    )
  ).toBeNull();
  expect(
    readReadingProgress(
      { ...value, progress: { ...value.progress, state: "unread", pagesRead: null } },
      readingConnection,
      readingTarget
    )
  ).toBeNull();
});
it("requires a fresh bounded binding review while allowing a proven binding with unknown progress", () => {
  const now = Date.parse("2026-11-16T10:00:00.000Z"),
    value = {
      ...readingFacts(),
      status: "ready",
      previewToken: id,
      expiresAt: "2026-11-16T10:10:00.000Z",
      existingRevision: null,
      progress: { ...readingFacts().progress, state: "unknown" },
    };
  expect(readReadingBinding(value, readingConnection, readingTarget, now)).not.toBeNull();
  for (const patch of [
    { expiresAt: "2026-11-16T10:00:00.000Z" },
    { expiresAt: "2026-11-16T11:00:00.000Z" },
    { previewToken: null },
    { source: null },
    { existingRevision: "invalid" },
    { status: "unknown" },
  ])
    expect(
      readReadingBinding({ ...value, ...patch }, readingConnection, readingTarget, now)
    ).toBeNull();
});
it("validates safe connection choices, native IDs and exact binding acknowledgements", () => {
  expect(
    readReadingConnections({ connections: [readingConnection], incomplete: true })?.incomplete
  ).toBe(true);
  expect(
    readReadingConnections({
      connections: [readingConnection, readingConnection],
      incomplete: false,
    })
  ).toBeNull();
  expect(validReadingItemId("kavita", "2147483647")).toBe(true);
  expect(validReadingItemId("kavita", "2147483648")).toBe(false);
  expect(validReadingItemId("kavita", "01")).toBe(false);
  expect(validReadingItemId("komga", "book_ID-1")).toBe(true);
  expect(validReadingItemId("komga", "../private")).toBe(false);
  expect(
    isReadingBindingSaved({ integrationId: id, fileAssetId: file, bound: true }, id, file)
  ).toBe(true);
  expect(
    isReadingBindingSaved({ integrationId: id, fileAssetId: parent, bound: true }, id, file)
  ).toBe(false);
});
