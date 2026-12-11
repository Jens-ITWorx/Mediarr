import { t } from "../i18n/messages.js";
import { z } from "zod";
import { API_V1, apiErrorSchema } from "@mediarr/contracts";
import { apiDisplayMessage } from "./api.js";
import type { QueryState } from "@tanstack/react-query";

// Fetch activity gates writes separately; only semantic changes discard an existing review.
export function comicReadingListReviewQuerySignature(
  states: readonly (QueryState | undefined)[]
): string {
  return JSON.stringify(states.map((query) => [query?.data, query?.status, query?.isInvalidated]));
}

export const COMIC_READING_LIST_LIMITS = {
  pageSize: 50,
  maxItems: 500,
  maxNameBytes: 256,
  maxDescriptionBytes: 4096,
  maxSeriesTitleBytes: 512,
  maxIssueIdentifierBytes: 256,
} as const;

export interface ComicReadingListMemberChange {
  kind: "existing";
  position: number;
  seriesTitle: string;
  issueIdentifier: string;
  issueIdentityId: string | null;
}

export type ComicReadingListMembershipChange =
  | ComicReadingListMemberChange
  | { kind: "issue"; issueId: string; expectedIssueRevision: string }
  | { kind: "descriptor"; seriesTitle: string; issueIdentifier: string };

export interface ComicReadingListSnapshot {
  id: string;
  name: string;
  description: string | null;
  source: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  revision: string;
  items: Array<{
    position: number;
    seriesTitle: string;
    issueIdentifier: string;
    issueIdentityId: string | null;
    linkedIssue: {
      state: "valid" | "invalid";
      identityId: string;
      seriesIdentityId: string | null;
      seriesTitle: string | null;
      issueIdentifier: string | null;
    } | null;
  }>;
}

export interface ComicReadingListPage {
  lists: Array<{
    id: string;
    name: string;
    descriptionPreview: string | null;
    source: string;
    updatedAt: string;
    archivedAt: string | null;
    memberCount: number;
    oversized: boolean;
    selectable: boolean;
  }>;
  pagination: { limit: number; offset: number; hasMore: boolean };
}

export interface ComicReadingListIssueCandidate {
  id: string;
  revision: string;
  seriesIdentityId: string;
  seriesTitle: string;
  issueIdentifier: string;
  title: string | null;
}

export type ComicReadingListDraftMember =
  | {
      key: string;
      kind: "existing";
      position: number;
      seriesTitle: string;
      issueIdentifier: string;
      issueIdentityId: string | null;
      linkedIssue: ComicReadingListSnapshot["items"][number]["linkedIssue"];
    }
  | {
      key: string;
      kind: "issue";
      issueId: string;
      expectedIssueRevision: string;
      seriesIdentityId: string;
      seriesTitle: string;
      issueIdentifier: string;
      title: string | null;
    }
  | {
      key: string;
      kind: "descriptor";
      seriesTitle: string;
      issueIdentifier: string;
    };

export function comicReadingListDraftFromSnapshot(
  snapshot: ComicReadingListSnapshot
): ComicReadingListDraftMember[] {
  return snapshot.items.map((item) => ({
    key: `existing:${item.position}`,
    kind: "existing",
    position: item.position,
    seriesTitle: item.seriesTitle,
    issueIdentifier: item.issueIdentifier,
    issueIdentityId: item.issueIdentityId,
    linkedIssue: item.linkedIssue,
  }));
}

export function comicReadingListMemberChanges(
  members: ComicReadingListDraftMember[]
): ComicReadingListMembershipChange[] {
  return members.map((member) => {
    if (member.kind === "existing")
      return {
        kind: "existing",
        position: member.position,
        seriesTitle: member.seriesTitle,
        issueIdentifier: member.issueIdentifier,
        issueIdentityId: member.issueIdentityId,
      };
    if (member.kind === "issue")
      return {
        kind: "issue",
        issueId: member.issueId,
        expectedIssueRevision: member.expectedIssueRevision,
      };
    return {
      kind: "descriptor",
      seriesTitle: member.seriesTitle,
      issueIdentifier: member.issueIdentifier,
    };
  });
}

export function comicReadingListHasChanges(
  snapshot: ComicReadingListSnapshot,
  draft: { name: string; description: string; members: ComicReadingListDraftMember[] }
): boolean {
  return Object.keys(comicReadingListChange(snapshot, draft)).length > 0;
}

export function comicReadingListChange(
  snapshot: ComicReadingListSnapshot,
  draft: { name: string; description: string; members: ComicReadingListDraftMember[] }
): { name?: string; description?: string | null; items?: ComicReadingListMembershipChange[] } {
  const change: {
    name?: string;
    description?: string | null;
    items?: ComicReadingListMembershipChange[];
  } = {};
  if (draft.name !== snapshot.name) change.name = draft.name;
  if (draft.description !== (snapshot.description ?? ""))
    change.description = draft.description === "" ? null : draft.description;
  const original = snapshot.items.map((item) => ({
    kind: "existing" as const,
    position: item.position,
    seriesTitle: item.seriesTitle,
    issueIdentifier: item.issueIdentifier,
    issueIdentityId: item.issueIdentityId,
  }));
  const proposed = comicReadingListMemberChanges(draft.members);
  if (JSON.stringify(original) !== JSON.stringify(proposed)) change.items = proposed;
  return change;
}

export function comicReadingListMemberLabel(member: ComicReadingListDraftMember): string {
  if (member.kind === "existing" && member.linkedIssue?.state === "valid") {
    const current = `${member.linkedIssue.seriesTitle} #${member.linkedIssue.issueIdentifier}`;
    const raw = `${member.seriesTitle} #${member.issueIdentifier}`;
    return current === raw ? current : t("residual.value0_stored_as_value1_6eb55e", { value0: current, value1: raw });
  }
  if (member.kind === "issue") {
    const canonical = `${member.seriesTitle} #${member.issueIdentifier}`;
    return member.title ? `${canonical} · ${member.title}` : canonical;
  }
  return `${member.seriesTitle} #${member.issueIdentifier}`;
}

export function comicReadingListSourceLabel(source: string): string {
  if (source === "cbl") return t("residual.comicbooklover_import_2055bb");
  if (source === "manual") return t("mediaSearchActions.manual");
  return t("residual.other_source_value0_1f1088", { value0: source });
}

const text = (max: number) => z.string().refine((v) => new TextEncoder().encode(v).length <= max);
const id = text(64).min(1);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const archiveTimestamp = z
  .string()
  .max(40)
  .datetime()
  .refine((value) => Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
const linked = z.strictObject({
  state: z.enum(["valid", "invalid"]),
  identityId: id,
  seriesIdentityId: id.nullable(),
  seriesTitle: text(512).nullable(),
  issueIdentifier: text(256).nullable(),
});
export const comicReadingListSnapshotSchema = z.strictObject({
  id,
  name: text(256),
  description: text(4096).nullable(),
  source: text(64),
  createdAt: text(512),
  updatedAt: text(512),
  archivedAt: archiveTimestamp.nullable(),
  revision,
  items: z
    .array(
      z.strictObject({
        position: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
        seriesTitle: text(512),
        issueIdentifier: text(256),
        issueIdentityId: id.nullable(),
        linkedIssue: linked.nullable(),
      })
    )
    .max(500),
});
export function parseComicReadingListSnapshot(value: unknown): ComicReadingListSnapshot {
  const snapshot = comicReadingListSnapshotSchema.parse(value);
  if (
    new Set(snapshot.items.map((item) => item.position)).size !== snapshot.items.length ||
    snapshot.items.some(
      (item, index) => index > 0 && item.position <= snapshot.items[index - 1]!.position
    ) ||
    snapshot.items.some(
      (item) =>
        item.issueIdentityId !== (item.linkedIssue?.identityId ?? null) ||
        (item.linkedIssue?.state === "valid" &&
          (item.linkedIssue.seriesIdentityId === null ||
            item.linkedIssue.seriesTitle === null ||
            item.linkedIssue.issueIdentifier === null))
    )
  )
    throw new Error(t("residual.invalid_reading_list_identity_projection_65f8e4"));
  return snapshot;
}
const pagination = z.strictObject({
  limit: z.number().int().min(1).max(100),
  offset: z.number().int().min(0).max(100000),
  hasMore: z.boolean(),
});
export const comicReadingListPageSchema = z.strictObject({
  lists: z
    .array(
      z.strictObject({
        id: text(64),
        name: text(256),
        descriptionPreview: text(640).nullable(),
        source: text(64),
        updatedAt: text(512),
        archivedAt: archiveTimestamp.nullable(),
        memberCount: z.number().int().min(0).max(501),
        oversized: z.boolean(),
        selectable: z.boolean(),
      })
    )
    .max(50),
  pagination: pagination.extend({ limit: z.number().int().min(1).max(50) }),
});
export const comicReadingListIssuePageSchema = z.strictObject({
  issues: z
    .array(
      z.strictObject({
        id,
        revision,
        seriesIdentityId: id,
        seriesTitle: text(512),
        issueIdentifier: text(256),
        title: text(512).nullable(),
      })
    )
    .max(100),
  pagination: pagination.extend({ offset: z.number().int().min(0).max(10000) }),
});

export function parseComicReadingListPage(value: unknown, offset: number): ComicReadingListPage {
  const page = comicReadingListPageSchema.parse(value);
  if (
    page.pagination.limit !== 50 ||
    page.pagination.offset !== offset ||
    page.lists.length > page.pagination.limit ||
    (page.pagination.hasMore && page.lists.length !== page.pagination.limit)
  )
    throw new Error(t("residual.reading_list_page_does_not_match_the_requested_range_670b8a"));
  return page;
}

export function parseComicReadingListIssuePage(value: unknown, offset: number) {
  const page = comicReadingListIssuePageSchema.parse(value);
  if (
    page.pagination.limit !== 25 ||
    page.pagination.offset !== offset ||
    page.issues.length > page.pagination.limit ||
    (page.pagination.hasMore && page.issues.length !== page.pagination.limit) ||
    new Set(page.issues.map((issue) => issue.id)).size !== page.issues.length
  )
    throw new Error(t("residual.issue_page_does_not_match_the_requested_range_2c68a0"));
  return page;
}
export const comicReadingListCreateAckSchema = z.strictObject({ id: z.string().uuid() });

export async function readComicReadingListState(path: string): Promise<unknown> {
  const response = await fetch(`${API_V1}${path}`, {
    credentials: "same-origin",
    cache: "no-store",
  });
  const value: unknown = await response.json();
  if (response.status !== 200) {
    const envelope = apiErrorSchema.safeParse(value);
    const message = envelope.success
      ? apiDisplayMessage(envelope.data).slice(0, 512)
      : value && typeof value === "object" && "message" in value && typeof value.message === "string"
        ? value.message.slice(0, 512)
        : t("residual.reading_list_state_unavailable_http_value0_4056ce", { value0: response.status });
    throw new Error(message);
  }
  return value;
}

export const comicReadingListDetailQueryKey = (id: string) =>
  ["comics", "reading-list", id] as const;

export function comicReadingListMetadataOptions(id: string | null) {
  return {
    queryKey: comicReadingListDetailQueryKey(id ?? "none"),
    queryFn: async () => {
      if (id === null) throw new Error(t("residual.no_reading_list_selected_f93ad2"));
      const snapshot = parseComicReadingListSnapshot(
        await readComicReadingListState(`/comics/reading-lists/${encodeURIComponent(id)}/metadata`)
      );
      if (snapshot.id !== id) throw new Error(t("comicReadingLists.wrongReadingListIdentity"));
      return snapshot;
    },
    enabled: id !== null,
    retry: false as const,
    refetchOnWindowFocus: false,
    staleTime: 0,
    refetchOnMount: "always" as const,
  };
}

export async function requestComicReadingListWrite(
  path: string,
  method: "POST" | "PUT",
  body: unknown,
  expectedStatus: 200 | 201 = method === "POST" ? 201 : 200
): Promise<unknown> {
  const response = await fetch(`${API_V1}${path}`, {
    method,
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (response.status !== expectedStatus)
    throw new Error(t("residual.reading_list_request_was_not_acknowledged_http_value_4002f4", { value0: response.status }));
  return response.json() as Promise<unknown>;
}

export function comicReadingListCreation(
  value: unknown,
  id: string,
  draft: { name: string; description: string }
): ComicReadingListSnapshot {
  const created = parseComicReadingListSnapshot(value);
  if (
    created.id !== id ||
    created.name !== draft.name ||
    created.description !== (draft.description || null) ||
    created.source !== "manual" ||
    created.archivedAt !== null ||
    created.items.length
  )
    throw new Error(t("residual.unverified_created_reading_list_dd3fbb"));
  return created;
}

export function comicReadingListAcknowledgement(
  value: unknown,
  before: ComicReadingListSnapshot,
  draft: { name: string; description: string; members: ComicReadingListDraftMember[] }
): ComicReadingListSnapshot {
  const after = parseComicReadingListSnapshot(value);
  const change = comicReadingListChange(before, draft);
  const expectedItems = change.items
    ? draft.members.map((member, position) => ({
        position,
        seriesTitle: member.seriesTitle,
        issueIdentifier: member.issueIdentifier,
        issueIdentityId:
          member.kind === "issue"
            ? member.issueId
            : member.kind === "existing"
              ? member.issueIdentityId
              : null,
        linkedIssue:
          member.kind === "issue"
            ? {
                state: "valid",
                identityId: member.issueId,
                seriesIdentityId: member.seriesIdentityId,
                seriesTitle: member.seriesTitle,
                issueIdentifier: member.issueIdentifier,
              }
            : member.kind === "existing"
              ? member.linkedIssue
              : null,
      }))
    : before.items;
  if (
    !Object.keys(change).length ||
    after.id !== before.id ||
    after.source !== before.source ||
    after.createdAt !== before.createdAt ||
    before.archivedAt !== null ||
    after.archivedAt !== null ||
    after.revision === before.revision ||
    after.updatedAt === before.updatedAt ||
    after.name !== (change.name ?? before.name) ||
    after.description !==
      (change.description !== undefined ? change.description : before.description) ||
    JSON.stringify(after.items) !== JSON.stringify(expectedItems)
  )
    throw new Error(t("residual.unverified_reading_list_acknowledgement_545334"));
  return after;
}

export function comicReadingListLifecycleAcknowledgement(
  value: unknown,
  before: ComicReadingListSnapshot,
  archived: boolean
): ComicReadingListSnapshot {
  const after = parseComicReadingListSnapshot(value);
  if (
    after.id !== before.id ||
    after.name !== before.name ||
    after.description !== before.description ||
    after.source !== before.source ||
    after.createdAt !== before.createdAt ||
    after.revision === before.revision ||
    after.updatedAt === before.updatedAt ||
    (archived ? after.archivedAt !== after.updatedAt : after.archivedAt !== null) ||
    (before.archivedAt !== null) === archived ||
    JSON.stringify(after.items) !== JSON.stringify(before.items)
  )
    throw new Error(t("residual.unverified_reading_list_lifecycle_acknowledgement_512424"));
  return after;
}
