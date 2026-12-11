import { t } from "../i18n/messages.js";
import { z } from "zod";
import {
  comicReadingListSnapshotSchema,
  readComicReadingListState,
} from "./comic-reading-lists.js";

const pageSize = 50;
const maxOffset = 100_000;
const byteText = (max: number) =>
  z.string().refine((value) => new TextEncoder().encode(value).length <= max);
const id = byteText(64).min(1);
const schema = z.strictObject({
  list: z.strictObject({
    id,
    name: byteText(256),
    source: byteText(64),
    updatedAt: byteText(512),
    archivedAt: comicReadingListSnapshotSchema.shape.archivedAt,
  }),
  items: z.array(comicReadingListSnapshotSchema.shape.items.element).max(pageSize),
  pagination: z.strictObject({
    limit: z.literal(pageSize),
    offset: z.number().int().min(0).max(maxOffset),
    hasMore: z.boolean(),
  }),
});

export type ComicReadingListMemberPage = z.infer<typeof schema>;

export function comicReadingListMemberPath(listId: string, offset: number): string {
  id.parse(listId);
  schema.shape.pagination.shape.offset.parse(offset);
  return `/comics/reading-lists/${encodeURIComponent(listId)}/members?limit=${pageSize}&offset=${offset}`;
}

export function parseComicReadingListMemberPage(
  value: unknown,
  listId: string,
  offset: number
): ComicReadingListMemberPage {
  comicReadingListMemberPath(listId, offset);
  const page = schema.parse(value);
  if (
    page.list.id !== listId ||
    page.pagination.offset !== offset ||
    (page.pagination.hasMore && page.items.length !== pageSize) ||
    new TextEncoder().encode(JSON.stringify(page)).length > 1_048_576 ||
    page.items.some(
      (item, index) =>
        (index > 0 && item.position <= page.items[index - 1]!.position) ||
        item.issueIdentityId !== (item.linkedIssue?.identityId ?? null) ||
        (item.linkedIssue?.state === "valid" &&
          (item.linkedIssue.seriesIdentityId === null ||
            item.linkedIssue.seriesTitle === null ||
            item.linkedIssue.issueIdentifier === null))
    )
  )
    throw new Error(t("residual.reading_list_member_page_does_not_match_the_requeste_5d5ef6"));
  return page;
}

export async function readComicReadingListMembers(
  listId: string,
  offset: number
): Promise<ComicReadingListMemberPage> {
  return parseComicReadingListMemberPage(
    await readComicReadingListState(comicReadingListMemberPath(listId, offset)),
    listId,
    offset
  );
}
