import { expect, it } from "vitest";
import {
  parseComicReadingListMemberPage,
  comicReadingListMemberPath,
} from "./comic-reading-list-members.js";

const listId = "list/preserved";
const member = (position: number) => ({
  position,
  seriesTitle: "Raw series",
  issueIdentifier: "Annual 01",
  issueIdentityId: null,
  linkedIssue: null,
});
const page = () => ({
  list: {
    id: listId,
    name: "Large list",
    source: "cbl",
    updatedAt: "2026-10-19T00:00:00.000Z",
    archivedAt: null,
  },
  items: Array.from({ length: 50 }, (_, index) => member(index * 2)),
  pagination: { limit: 50, offset: 0, hasMore: true },
});

it("accepts bounded sparse-position pages without turning them into editable snapshots", () => {
  expect(parseComicReadingListMemberPage(page(), listId, 0).items).toHaveLength(50);
  expect(comicReadingListMemberPath(listId, 50)).toBe(
    "/comics/reading-lists/list%2Fpreserved/members?limit=50&offset=50"
  );
  expect(
    parseComicReadingListMemberPage(
      { ...page(), items: [], pagination: { limit: 50, offset: 1000, hasMore: false } },
      listId,
      1000
    ).items
  ).toEqual([]);
});

it.each([
  "identity",
  "offset",
  "limit",
  "short",
  "order",
  "duplicate",
  "oversized",
  "linked",
  "extra",
])("rejects inconsistent %s page evidence", (drift) => {
  const value = page();
  if (drift === "identity") value.list.id = "other";
  if (drift === "offset") value.pagination.offset = 50;
  if (drift === "limit") value.pagination.limit = 51;
  if (drift === "short") value.items.pop();
  if (drift === "order") value.items.reverse();
  if (drift === "duplicate") value.items[1]!.position = 0;
  if (drift === "oversized") value.items[0]!.seriesTitle = "x".repeat(513);
  if (drift === "linked") Object.assign(value.items[0]!, { issueIdentityId: "missing" });
  if (drift === "extra") Object.assign(value, { editable: true });
  expect(() => parseComicReadingListMemberPage(value, listId, 0)).toThrow();
});

it.each([-1, 0.5, 100001, Number.NaN])("refuses invalid requested offset %s", (offset) => {
  expect(() => comicReadingListMemberPath(listId, offset)).toThrow();
});
