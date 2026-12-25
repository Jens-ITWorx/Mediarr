import { createHash, randomUUID } from "node:crypto";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";

export const COMIC_READING_LIST_LIMITS = {
  pageSize: 50,
  maxOffset: 100_000,
  maxItems: 500,
  maxNameBytes: 256,
  maxDescriptionBytes: 4096,
  maxSourceBytes: 64,
  maxSeriesTitleBytes: 512,
  maxIssueIdentifierBytes: 256,
  maxIdentityIdBytes: 64,
  maxIssueEvidenceCellBytes: 512,
  maxAggregateBytes: 1_048_576,
  issuePageSize: 100,
  maxIssueOffset: 10_000,
  maxSearchBytes: 120,
} as const;

export class ComicReadingListOperatorError extends Error {
  constructor(
    readonly statusCode: 400 | 404 | 409 | 413 | 422,
    message: string
  ) {
    super(message);
    this.name = "ComicReadingListOperatorError";
  }
}

export interface ComicReadingListSummary {
  id: string;
  name: string;
  descriptionPreview: string | null;
  source: string;
  updatedAt: string;
  archivedAt: string | null;
  memberCount: number;
  oversized: boolean;
  selectable: boolean;
}

export interface ComicReadingListPage {
  lists: ComicReadingListSummary[];
  pagination: { limit: number; offset: number; hasMore: boolean };
}

export interface ComicReadingListItemSnapshot {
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
}

export interface ComicReadingListSnapshot {
  id: string;
  name: string;
  description: string | null;
  source: string;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  revision: string;
  items: ComicReadingListItemSnapshot[];
}

export interface ComicReadingListMemberPage {
  list: Pick<ComicReadingListSnapshot, "id" | "name" | "source" | "updatedAt" | "archivedAt">;
  items: ComicReadingListItemSnapshot[];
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

export type ComicReadingListMemberChange =
  | {
      kind: "existing";
      position: number;
      seriesTitle: string;
      issueIdentifier: string;
      issueIdentityId: string | null;
    }
  | { kind: "issue"; issueId: string; expectedIssueRevision: string }
  | { kind: "descriptor"; seriesTitle: string; issueIdentifier: string };

export interface ComicReadingListChange {
  name?: string;
  description?: string | null;
  items?: ComicReadingListMemberChange[];
}

export type ComicReadingListAuthorize = (transaction: Db) => Promise<void>;

interface RawParent {
  id: string;
  name: string;
  description: string | null;
  source: string;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

interface RawMember {
  cbl_volume_year?: number | null;
  position: number;
  issue_identity_id: string | null;
  series_title: string;
  issue_identifier: string;
}

interface LinkedIssueEvidence {
  identityId: string;
  rowPresent: boolean;
  issueIdentityKind: string | null;
  issueIdentityCreatedAt: string | null;
  issueIdentityUpdatedAt: string | null;
  seriesIdentityId: string | null;
  seriesIdentityKind: string | null;
  seriesIdentityCreatedAt: string | null;
  seriesIdentityUpdatedAt: string | null;
  seriesTitle: string | null;
  issueIdentifier: string | null;
  issueTitle: string | null;
  issueUpdatedAt: string | null;
  seriesUpdatedAt: string | null;
  state: "valid" | "invalid";
}

interface HydratedSnapshot {
  parent: RawParent;
  members: RawMember[];
  linked: Map<string, LinkedIssueEvidence>;
  value: ComicReadingListSnapshot;
}

interface DesiredMember {
  value: Omit<RawMember, "position">;
  existing: boolean;
  canonicalKey: string;
  issueRevision?: string;
}

const issueRevision = (evidence: LinkedIssueEvidence) =>
  createHash("sha256").update(JSON.stringify(evidence)).digest("hex");

const utf8Bytes = (value: string | null): number =>
  value === null ? 0 : Buffer.byteLength(value, "utf8");
const asCount = (value: number | string | bigint | null | undefined): number => Number(value ?? 0);
const pairKey = (seriesTitle: string, issueIdentifier: string): string =>
  JSON.stringify([seriesTitle, issueIdentifier]);

function fail(statusCode: 400 | 404 | 409 | 413 | 422, message: string): never {
  throw new ComicReadingListOperatorError(statusCode, message);
}

function checkCell(value: string | null, max: number, label: string): number {
  const bytes = utf8Bytes(value);
  if (bytes > max) fail(413, `${label} exceeds the reading-list inspection limit.`);
  return bytes;
}

function nextTimestamp(current: string): string {
  const parsed = Date.parse(current);
  const next = Math.max(Date.now(), Number.isFinite(parsed) ? parsed + 1 : 0);
  return new Date(next).toISOString();
}

function assertPositivePage(
  limit: number,
  offset: number,
  maxLimit: number,
  maxOffset: number
): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit)
    fail(400, "The requested page size is outside the supported range.");
  if (!Number.isInteger(offset) || offset < 0 || offset > maxOffset)
    fail(400, "The requested page offset is outside the supported range.");
}

function assertParentValue(parent: RawParent): number {
  let bytes = checkCell(parent.name, COMIC_READING_LIST_LIMITS.maxNameBytes, "Reading-list name");
  bytes += checkCell(
    parent.description,
    COMIC_READING_LIST_LIMITS.maxDescriptionBytes,
    "Reading-list description"
  );
  bytes += checkCell(
    parent.source,
    COMIC_READING_LIST_LIMITS.maxSourceBytes,
    "Reading-list source"
  );
  bytes += checkCell(parent.id, COMIC_READING_LIST_LIMITS.maxIdentityIdBytes, "Reading-list ID");
  bytes += checkCell(
    parent.created_at,
    COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes,
    "Reading-list timestamp"
  );
  bytes += checkCell(
    parent.updated_at,
    COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes,
    "Reading-list timestamp"
  );
  bytes += checkCell(
    parent.archived_at,
    COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes,
    "Reading-list archive timestamp"
  );
  if (parent.archived_at !== null && !isLifecycleTimestamp(parent.archived_at))
    fail(409, "Reading-list archive timestamp is corrupt; refresh the list for review.");
  return bytes;
}

function isLifecycleTimestamp(value: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}

function assertMemberValues(member: RawMember): number {
  if (!Number.isSafeInteger(member.position) || member.position < 0)
    fail(413, "Reading-list position is outside the bounded inspection range.");
  let bytes = utf8Bytes(String(member.position));
  bytes += checkCell(
    member.series_title,
    COMIC_READING_LIST_LIMITS.maxSeriesTitleBytes,
    "Series descriptor"
  );
  bytes += checkCell(
    member.issue_identifier,
    COMIC_READING_LIST_LIMITS.maxIssueIdentifierBytes,
    "Issue descriptor"
  );
  bytes += checkCell(
    member.issue_identity_id,
    COMIC_READING_LIST_LIMITS.maxIdentityIdBytes,
    "Issue identity ID"
  );
  return bytes;
}

function linkedEvidenceBytes(evidence: LinkedIssueEvidence): number {
  let bytes = checkCell(
    evidence.identityId,
    COMIC_READING_LIST_LIMITS.maxIdentityIdBytes,
    "Issue identity ID"
  );
  for (const [value, label] of [
    [evidence.issueIdentityKind, "Issue identity kind"],
    [evidence.issueIdentityCreatedAt, "Issue identity timestamp"],
    [evidence.issueIdentityUpdatedAt, "Issue identity timestamp"],
    [evidence.seriesIdentityId, "Series identity ID"],
    [evidence.seriesIdentityKind, "Series identity kind"],
    [evidence.seriesIdentityCreatedAt, "Series identity timestamp"],
    [evidence.seriesIdentityUpdatedAt, "Series identity timestamp"],
    [evidence.seriesTitle, "Current series title"],
    [evidence.issueIdentifier, "Current issue identifier"],
    [evidence.issueTitle, "Current issue title"],
    [evidence.issueUpdatedAt, "Issue timestamp"],
    [evidence.seriesUpdatedAt, "Series timestamp"],
  ] as const) {
    bytes += checkCell(value, COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes, label);
  }
  return bytes;
}

function sameMember(left: RawMember, right: Omit<RawMember, "position">): boolean {
  return (
    left.issue_identity_id === right.issue_identity_id &&
    left.series_title === right.series_title &&
    left.issue_identifier === right.issue_identifier
  );
}

function sameMembers(left: RawMember[], right: RawMember[]): boolean {
  return (
    left.length === right.length &&
    left.every((member, position) => {
      const other = right[position];
      return !!other && member.position === other.position &&
        (member.cbl_volume_year ?? null) === (other.cbl_volume_year ?? null) && sameMember(member, other);
    })
  );
}

function sameLinked(
  left: Map<string, LinkedIssueEvidence>,
  right: Map<string, LinkedIssueEvidence>
): boolean {
  const ordered = (items: Map<string, LinkedIssueEvidence>) =>
    [...items.values()].sort((a, b) => a.identityId.localeCompare(b.identityId));
  return JSON.stringify(ordered(left)) === JSON.stringify(ordered(right));
}

function linkedEvidenceWithinLimit(ids: string[], maxBytes: number) {
  // Requested IDs are retained even when their issue row is missing.
  const identityBytes = ids.reduce((bytes, id) => bytes + utf8Bytes(id), 0);
  return sql<boolean>`${identityBytes} + (select coalesce(sum(coalesce(octet_length(i.series_identity_id), 0) + coalesce(octet_length(i.issue_identifier), 0) + coalesce(octet_length(i.title), 0) + coalesce(octet_length(i.updated_at), 0) + coalesce(octet_length(ii.kind), 0) + coalesce(octet_length(ii.created_at), 0) + coalesce(octet_length(ii.updated_at), 0) + coalesce(octet_length(s.title), 0) + coalesce(octet_length(s.updated_at), 0) + coalesce(octet_length(si.kind), 0) + coalesce(octet_length(si.created_at), 0) + coalesce(octet_length(si.updated_at), 0)), 0) from comic_issues i left join media_identities ii on ii.id = i.identity_id left join comic_series s on s.identity_id = i.series_identity_id left join media_identities si on si.id = s.identity_id where i.identity_id in (${sql.join(ids)})) <= ${maxBytes}`;
}

function validPosition(db: Db, column: string) {
  const ref = sql.ref(column);
  const numeric = sql<boolean>`${ref} >= 0 and ${ref} <= cast(${Number.MAX_SAFE_INTEGER} as bigint)`;
  return isPostgresDb(db) ? numeric : sql<boolean>`typeof(${ref}) = 'integer' and ${numeric}`;
}

function textStorage(db: Db, columns: readonly string[]) {
  return isPostgresDb(db)
    ? sql<boolean>`true`
    : sql<boolean>`${sql.join(
        columns.map((column) => sql`typeof(${sql.ref(column)}) in ('text', 'null')`),
        sql` and `
      )}`;
}

function boundedText(db: Db, column: string, maxBytes: number, nullable = false) {
  const ref = sql.ref(column);
  return sql<boolean>`${textStorage(db, [column])} and ${nullable ? sql`true` : sql`${ref} is not null`} and coalesce(octet_length(${ref}), 0) <= ${maxBytes}`;
}

export class ComicReadingListOperator {
  constructor(private readonly db: Db) {}

  async list(input: {
    limit: number;
    offset: number;
    state?: "active" | "archived" | "all";
  }): Promise<ComicReadingListPage> {
    const { limit, offset } = input;
    const state = input.state ?? "active";
    if (state !== "active" && state !== "archived" && state !== "all")
      fail(400, "The requested reading-list state is invalid.");
    assertPositivePage(
      limit,
      offset,
      COMIC_READING_LIST_LIMITS.pageSize,
      COMIC_READING_LIST_LIMITS.maxOffset
    );
    const rows = await this.db
      .selectFrom("comic_reading_lists")
      .select([
        sql<string>`case when octet_length(id) <= ${COMIC_READING_LIST_LIMITS.maxIdentityIdBytes} then id else '' end`.as(
          "id"
        ),
        sql<string>`case when octet_length(updated_at) <= ${COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes} then updated_at else '' end`.as(
          "updated_at"
        ),
        sql<
          string | null
        >`case when archived_at is null then null when octet_length(archived_at) <= ${COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes} then archived_at else '' end`.as(
          "archived_at"
        ),
        sql<string>`case when octet_length(name) <= ${COMIC_READING_LIST_LIMITS.maxNameBytes} then name else substr(name, 1, 64) end`.as(
          "name"
        ),
        sql<
          string | null
        >`case when description is null then null else substr(description, 1, 160) end`.as(
          "description_preview"
        ),
        sql<string>`case when octet_length(source) <= ${COMIC_READING_LIST_LIMITS.maxSourceBytes} then source else substr(source, 1, 16) end`.as(
          "source"
        ),
        sql<number>`octet_length(name)`.as("name_bytes"),
        sql<number>`octet_length(comic_reading_lists.id)`.as("id_bytes"),
        sql<number>`octet_length(comic_reading_lists.updated_at)`.as("updated_bytes"),
        sql<number>`coalesce(octet_length(comic_reading_lists.archived_at), 0)`.as(
          "archived_bytes"
        ),
        sql<number>`octet_length(comic_reading_lists.created_at)`.as("created_bytes"),
        sql<number>`coalesce(octet_length(description), 0)`.as("description_bytes"),
        sql<number>`octet_length(source)`.as("source_bytes"),
        sql<number>`case when (select count(*) from comic_reading_list_items m where m.list_id = comic_reading_lists.id) > ${COMIC_READING_LIST_LIMITS.maxItems} then ${COMIC_READING_LIST_LIMITS.maxItems + 1} else (select count(*) from comic_reading_list_items m where m.list_id = comic_reading_lists.id) end`.as(
          "member_count"
        ),
        sql<number>`case when coalesce((select sum(octet_length(m.series_title) + octet_length(m.issue_identifier) + coalesce(octet_length(m.issue_identity_id), 0)) from comic_reading_list_items m where m.list_id = comic_reading_lists.id), 0) > ${COMIC_READING_LIST_LIMITS.maxAggregateBytes} then ${COMIC_READING_LIST_LIMITS.maxAggregateBytes + 1} else coalesce((select sum(octet_length(m.series_title) + octet_length(m.issue_identifier) + coalesce(octet_length(m.issue_identity_id), 0)) from comic_reading_list_items m where m.list_id = comic_reading_lists.id), 0) end`.as(
          "member_bytes"
        ),
        sql<number>`coalesce((select max(octet_length(m.series_title)) from comic_reading_list_items m where m.list_id = comic_reading_lists.id), 0)`.as(
          "max_series_bytes"
        ),
        sql<number>`coalesce((select max(octet_length(m.issue_identifier)) from comic_reading_list_items m where m.list_id = comic_reading_lists.id), 0)`.as(
          "max_issue_bytes"
        ),
        sql<number>`coalesce((select max(coalesce(octet_length(m.issue_identity_id), 0)) from comic_reading_list_items m where m.list_id = comic_reading_lists.id), 0)`.as(
          "max_id_bytes"
        ),
        sql<number>`coalesce((select max(case when ${validPosition(this.db, "m.position")} then 0 else 1 end) from comic_reading_list_items m where m.list_id = comic_reading_lists.id), 0)`.as(
          "invalid_position"
        ),
      ])
      .$if(state === "active", (query) => query.where("archived_at", "is", null))
      .$if(state === "archived", (query) => query.where("archived_at", "is not", null))
      .orderBy("comic_reading_lists.updated_at", "desc")
      .orderBy("comic_reading_lists.id", "asc")
      .limit(limit + 1)
      .offset(offset)
      .execute();

    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const lists = pageRows.map((row) => {
      const memberCount = asCount(row.member_count);
      const oversized =
        asCount(row.id_bytes) > COMIC_READING_LIST_LIMITS.maxIdentityIdBytes ||
        asCount(row.updated_bytes) > COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes ||
        asCount(row.archived_bytes) > COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes ||
        (row.archived_at !== null && !isLifecycleTimestamp(row.archived_at)) ||
        asCount(row.created_bytes) > COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes ||
        asCount(row.name_bytes) > COMIC_READING_LIST_LIMITS.maxNameBytes ||
        asCount(row.description_bytes) > COMIC_READING_LIST_LIMITS.maxDescriptionBytes ||
        asCount(row.source_bytes) > COMIC_READING_LIST_LIMITS.maxSourceBytes ||
        memberCount > COMIC_READING_LIST_LIMITS.maxItems ||
        asCount(row.member_bytes) > COMIC_READING_LIST_LIMITS.maxAggregateBytes ||
        asCount(row.max_series_bytes) > COMIC_READING_LIST_LIMITS.maxSeriesTitleBytes ||
        asCount(row.max_issue_bytes) > COMIC_READING_LIST_LIMITS.maxIssueIdentifierBytes ||
        asCount(row.invalid_position) !== 0 ||
        asCount(row.max_id_bytes) > COMIC_READING_LIST_LIMITS.maxIdentityIdBytes;
      return {
        id: row.id,
        name: row.name,
        descriptionPreview: row.description_preview,
        source: row.source,
        updatedAt: row.updated_at,
        archivedAt:
          asCount(row.archived_bytes) <= COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes &&
          (row.archived_at === null || isLifecycleTimestamp(row.archived_at))
            ? row.archived_at
            : null,
        memberCount,
        oversized,
        selectable: asCount(row.id_bytes) <= COMIC_READING_LIST_LIMITS.maxIdentityIdBytes,
      };
    });
    return { lists, pagination: { limit, offset, hasMore } };
  }

  async getSnapshot(id: string): Promise<ComicReadingListSnapshot> {
    return this.db.transaction().execute(async (trx) => (await this.#loadSnapshot(trx, id)).value);
  }

  async members(
    id: string,
    { limit, offset }: { limit: number; offset: number }
  ): Promise<ComicReadingListMemberPage> {
    assertPositivePage(
      limit,
      offset,
      COMIC_READING_LIST_LIMITS.pageSize,
      COMIC_READING_LIST_LIMITS.maxOffset
    );
    if (
      typeof id !== "string" ||
      !id ||
      utf8Bytes(id) > COMIC_READING_LIST_LIMITS.maxIdentityIdBytes
    )
      fail(400, "The reading-list identity is outside the supported range.");
    const transaction = this.db.transaction();
    return (
      isPostgresDb(this.db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(async (db) => {
      const parentSafe = sql<boolean>`${boundedText(db, "id", COMIC_READING_LIST_LIMITS.maxIdentityIdBytes)} and ${boundedText(db, "name", COMIC_READING_LIST_LIMITS.maxNameBytes)} and ${boundedText(db, "source", COMIC_READING_LIST_LIMITS.maxSourceBytes)} and ${boundedText(db, "updated_at", COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes)} and ${boundedText(db, "archived_at", COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes, true)}`;
      const parent = await db
        .selectFrom("comic_reading_lists")
        .select([
          parentSafe.as("valid"),
          sql<string | null>`case when ${parentSafe} then name else null end`.as("name"),
          sql<string | null>`case when ${parentSafe} then source else null end`.as("source"),
          sql<string | null>`case when ${parentSafe} then updated_at else null end`.as(
            "updated_at"
          ),
          sql<string | null>`case when ${parentSafe} then archived_at else null end`.as(
            "archived_at"
          ),
        ])
        .where("id", "=", id)
        .executeTakeFirst();
      if (!parent) fail(404, "Reading list not found.");
      if (
        !parent.valid ||
        parent.name === null ||
        parent.source === null ||
        parent.updated_at === null
      )
        fail(413, "Reading-list metadata exceeds the bounded inspection limit.");
      if (parent.archived_at !== null && !isLifecycleTimestamp(parent.archived_at))
        fail(409, "Reading-list archive timestamp is corrupt; refresh the list for review.");
      if (isPostgresDb(db) && !(await hasConsistentReadIsolation(db)))
        fail(409, "Reading-list paging requires a consistent transaction snapshot.");
      // Guard the selected window in SQL; corrupt rows must never be filtered out or hydrated.
      const memberSafe = sql<boolean>`${validPosition(db, "position")} and ${boundedText(db, "series_title", COMIC_READING_LIST_LIMITS.maxSeriesTitleBytes)} and ${boundedText(db, "issue_identifier", COMIC_READING_LIST_LIMITS.maxIssueIdentifierBytes)} and ${boundedText(db, "issue_identity_id", COMIC_READING_LIST_LIMITS.maxIdentityIdBytes, true)}`;
      const rows = await db
        .selectFrom("comic_reading_list_items")
        .select([
          memberSafe.as("valid"),
          sql<number | null>`case when ${memberSafe} then position else null end`.as("position"),
          sql<string | null>`case when ${memberSafe} then series_title else null end`.as(
            "series_title"
          ),
          sql<string | null>`case when ${memberSafe} then issue_identifier else null end`.as(
            "issue_identifier"
          ),
          sql<string | null>`case when ${memberSafe} then issue_identity_id else null end`.as(
            "issue_identity_id"
          ),
        ])
        .where("list_id", "=", id)
        .orderBy("comic_reading_list_items.position", "asc")
        .limit(limit + 1)
        .offset(offset)
        .execute();
      if (rows.some((row) => !row.valid))
        fail(413, "Reading-list membership exceeds the bounded inspection limit.");
      const members: RawMember[] = rows.slice(0, limit).map((row) => {
        if (row.position === null || row.series_title === null || row.issue_identifier === null)
          fail(413, "Reading-list membership is corrupt.");
        return {
          position: row.position,
          series_title: row.series_title,
          issue_identifier: row.issue_identifier,
          issue_identity_id: row.issue_identity_id,
        };
      });
      let bytes = [
        id,
        parent.name,
        parent.source,
        parent.updated_at,
        parent.archived_at,
      ].reduce<number>((sum, cell) => sum + utf8Bytes(cell), 0);
      for (const member of members) bytes += assertMemberValues(member);
      if (bytes > COMIC_READING_LIST_LIMITS.maxAggregateBytes)
        fail(413, "Reading-list page exceeds the bounded inspection payload.");
      const ids = [
        ...new Set(
          members
            .map((row) => row.issue_identity_id)
            .filter((value): value is string => value !== null)
        ),
      ];
      const linked = await this.#loadLinkedEvidence(
        db,
        ids,
        false,
        COMIC_READING_LIST_LIMITS.maxAggregateBytes - bytes
      );
      for (const evidence of linked.values()) bytes += linkedEvidenceBytes(evidence);
      if (bytes > COMIC_READING_LIST_LIMITS.maxAggregateBytes)
        fail(413, "Reading-list page exceeds the bounded inspection payload.");
      return {
        list: {
          id,
          name: parent.name,
          source: parent.source,
          updatedAt: parent.updated_at,
          archivedAt: parent.archived_at,
        },
        items: members.map((member) => {
          const evidence = member.issue_identity_id
            ? linked.get(member.issue_identity_id)
            : undefined;
          return {
            position: member.position,
            seriesTitle: member.series_title,
            issueIdentifier: member.issue_identifier,
            issueIdentityId: member.issue_identity_id,
            linkedIssue: member.issue_identity_id
              ? {
                  state: evidence?.state ?? "invalid",
                  identityId: member.issue_identity_id,
                  seriesIdentityId: evidence?.seriesIdentityId ?? null,
                  seriesTitle: evidence?.seriesTitle ?? null,
                  issueIdentifier: evidence?.issueIdentifier ?? null,
                }
              : null,
          };
        }),
        pagination: { limit, offset, hasMore: rows.length > limit },
      };
    });
  }

  async searchIssues(input: { query: string; limit: number; offset: number }): Promise<{
    issues: ComicReadingListIssueCandidate[];
    pagination: { limit: number; offset: number; hasMore: boolean };
  }> {
    assertPositivePage(
      input.limit,
      input.offset,
      COMIC_READING_LIST_LIMITS.issuePageSize,
      COMIC_READING_LIST_LIMITS.maxIssueOffset
    );
    const query = input.query.trim();
    if (!query || utf8Bytes(query) > COMIC_READING_LIST_LIMITS.maxSearchBytes)
      fail(400, "Enter a bounded issue search term.");
    const pattern = `%${query.toLocaleLowerCase()}%`;
    const rows = await this.db
      .selectFrom("comic_issues")
      .innerJoin("comic_series", "comic_series.identity_id", "comic_issues.series_identity_id")
      .innerJoin(
        "media_identities as issue_identity",
        "issue_identity.id",
        "comic_issues.identity_id"
      )
      .innerJoin(
        "media_identities as series_identity",
        "series_identity.id",
        "comic_series.identity_id"
      )
      .select([
        "comic_issues.identity_id as id",
        "comic_issues.series_identity_id as series_identity_id",
        "comic_series.title as series_title",
        "comic_issues.issue_identifier as issue_identifier",
        sql<
          string | null
        >`case when comic_issues.title is null then null when octet_length(comic_issues.title) <= ${COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes} then comic_issues.title else substr(comic_issues.title, 1, 96) end`.as(
          "title"
        ),
        sql<number>`octet_length(comic_issues.identity_id)`.as("id_bytes"),
        sql<number>`octet_length(comic_issues.series_identity_id)`.as("series_id_bytes"),
        sql<number>`octet_length(comic_series.title)`.as("series_title_bytes"),
        sql<number>`octet_length(comic_issues.issue_identifier)`.as("issue_identifier_bytes"),
        sql<number>`coalesce(octet_length(comic_issues.title), 0)`.as("title_bytes"),
      ])
      .where("issue_identity.kind", "=", "comic-issue")
      .where("series_identity.kind", "=", "comic-series")
      .where(
        sql<boolean>`octet_length(comic_issues.identity_id) <= ${COMIC_READING_LIST_LIMITS.maxIdentityIdBytes}`
      )
      .where(
        sql<boolean>`octet_length(comic_issues.series_identity_id) <= ${COMIC_READING_LIST_LIMITS.maxIdentityIdBytes}`
      )
      .where(
        sql<boolean>`octet_length(comic_series.title) <= ${COMIC_READING_LIST_LIMITS.maxSeriesTitleBytes}`
      )
      .where(
        sql<boolean>`octet_length(comic_issues.issue_identifier) <= ${COMIC_READING_LIST_LIMITS.maxIssueIdentifierBytes}`
      )
      .where(
        sql<boolean>`coalesce(octet_length(comic_issues.title), 0) <= ${COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes}`
      )
      .where(
        sql<boolean>`lower(comic_series.title) like ${pattern} or lower(comic_issues.issue_identifier) like ${pattern} or lower(coalesce(comic_issues.title, '')) like ${pattern}`
      )
      .orderBy("comic_series.title", "asc")
      .orderBy("comic_issues.issue_sort_key", "asc")
      .orderBy("comic_issues.identity_id", "asc")
      .limit(input.limit + 1)
      .offset(input.offset)
      .execute();
    const hasMore = rows.length > input.limit;
    const evidence = await this.#loadLinkedEvidence(
      this.db,
      rows.slice(0, input.limit).map((row) => row.id)
    );
    const issues = rows.slice(0, input.limit).map((row) => {
      const current = evidence.get(row.id);
      if (
        !current ||
        current.state !== "valid" ||
        current.seriesIdentityId !== row.series_identity_id ||
        current.seriesTitle !== row.series_title ||
        current.issueIdentifier !== row.issue_identifier ||
        current.issueTitle !== row.title
      )
        fail(409, "Issue search changed during inspection; search again.");
      const bytes =
        checkCell(row.id, COMIC_READING_LIST_LIMITS.maxIdentityIdBytes, "Issue identity ID") +
        checkCell(
          row.series_identity_id,
          COMIC_READING_LIST_LIMITS.maxIdentityIdBytes,
          "Series identity ID"
        ) +
        checkCell(row.series_title, COMIC_READING_LIST_LIMITS.maxSeriesTitleBytes, "Series title") +
        checkCell(
          row.issue_identifier,
          COMIC_READING_LIST_LIMITS.maxIssueIdentifierBytes,
          "Issue identifier"
        ) +
        checkCell(row.title, COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes, "Issue title");
      if (bytes > COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes * 4)
        fail(413, "Issue search results exceed the bounded inspection payload.");
      return {
        id: row.id,
        revision: issueRevision(current),
        seriesIdentityId: row.series_identity_id,
        seriesTitle: row.series_title,
        issueIdentifier: row.issue_identifier,
        title: row.title,
      };
    });
    return { issues, pagination: { limit: input.limit, offset: input.offset, hasMore } };
  }

  async create(
    input: { name: string; description?: string | null },
    authorize: ComicReadingListAuthorize
  ): Promise<ComicReadingListSnapshot> {
    const name = this.#validateName(input.name);
    const description = input.description ?? null;
    checkCell(
      description,
      COMIC_READING_LIST_LIMITS.maxDescriptionBytes,
      "Reading-list description"
    );
    const id = randomUUID();
    const now = new Date().toISOString();
    return this.db.transaction().execute(async (trx) => {
      await authorize(trx);
      await trx
        .insertInto("comic_reading_lists")
        .values({ id, name, description, source: "manual", created_at: now, updated_at: now })
        .execute();
      await authorize(trx);
      const created = await this.#loadSnapshot(trx, id);
      if (
        created.parent.id !== id ||
        created.parent.name !== name ||
        created.parent.description !== description ||
        created.parent.source !== "manual" ||
        created.parent.created_at !== now ||
        created.parent.updated_at !== now ||
        created.parent.archived_at !== null ||
        created.members.length !== 0
      )
        fail(409, "The reading list changed while it was being created.");
      return created.value;
    });
  }

  async update(
    id: string,
    expectedRevision: string,
    change: ComicReadingListChange,
    authorize: ComicReadingListAuthorize
  ): Promise<ComicReadingListSnapshot> {
    if (!/^[a-f0-9]{64}$/.test(expectedRevision))
      fail(400, "A current reading-list revision is required.");
    if (change.name === undefined && change.description === undefined && change.items === undefined)
      fail(400, "Provide at least one reading-list field to change.");

    return this.db.transaction().execute(async (trx) => {
      await authorize(trx);
      const before = await this.#loadSnapshot(trx, id, true);
      if (before.value.revision !== expectedRevision)
        fail(
          409,
          "The reading list changed after review. Refresh it and review the current values."
        );
      if (before.parent.archived_at !== null)
        fail(409, "Archived reading lists must be restored before editing.");

      const nextName =
        change.name === undefined ? before.parent.name : this.#validateName(change.name);
      const nextDescription =
        change.description === undefined ? before.parent.description : change.description;
      checkCell(
        nextDescription,
        COMIC_READING_LIST_LIMITS.maxDescriptionBytes,
        "Reading-list description"
      );
      const desiredMembers =
        change.items === undefined ? null : await this.#desiredMembers(trx, before, change.items);
      const desiredRows =
        desiredMembers?.map((member, position) => ({
          ...member.value,
          position,
        })) ?? before.members;

      const parentChanged =
        nextName !== before.parent.name || nextDescription !== before.parent.description;
      const membersChanged = desiredMembers !== null && !sameMembers(before.members, desiredRows);
      if (!parentChanged && !membersChanged)
        fail(400, "The reviewed reading-list changes do not change any current value.");

      const updatedAt = nextTimestamp(before.parent.updated_at);
      let claim = trx
        .updateTable("comic_reading_lists")
        .set({ name: nextName, description: nextDescription, updated_at: updatedAt })
        .where("id", "=", id)
        .where("name", "=", before.parent.name)
        .where("source", "=", before.parent.source)
        .where("created_at", "=", before.parent.created_at)
        .where("updated_at", "=", before.parent.updated_at)
        .where("archived_at", "is", null);
      claim =
        before.parent.description === null
          ? claim.where("description", "is", null)
          : claim.where("description", "=", before.parent.description);
      const claimed = await claim.executeTakeFirst();
      if (asCount(claimed.numUpdatedRows) !== 1)
        fail(
          409,
          "The reading list changed after review. Refresh it and review the current values."
        );

      await authorize(trx);
      const locked = await this.#loadSnapshot(trx, id);
      if (
        locked.parent.id !== before.parent.id ||
        locked.parent.name !== nextName ||
        locked.parent.description !== nextDescription ||
        locked.parent.source !== before.parent.source ||
        locked.parent.created_at !== before.parent.created_at ||
        locked.parent.archived_at !== null ||
        locked.parent.updated_at !== updatedAt ||
        !sameMembers(locked.members, before.members) ||
        !sameLinked(locked.linked, before.linked)
      )
        fail(409, "Reading-list membership or linked issue identity changed during the save.");

      if (change.items) await this.#desiredMembers(trx, before, change.items);
      if (membersChanged) {
        await trx.deleteFrom("comic_reading_list_items").where("list_id", "=", id).execute();
        if (desiredRows.length) {
          await trx
            .insertInto("comic_reading_list_items")
            .values(
              desiredRows.map((member) => ({
                list_id: id,
                position: member.position,
                cbl_volume_year: member.cbl_volume_year ?? null,
                issue_identity_id: member.issue_identity_id,
                series_title: member.series_title,
                issue_identifier: member.issue_identifier,
              }))
            )
            .execute();
        }
      }

      await authorize(trx);
      const after = await this.#loadSnapshot(trx, id);
      const finalLinked = await this.#loadLinkedEvidence(trx, [...locked.linked.keys()]);
      if (
        after.parent.id !== id ||
        after.parent.name !== nextName ||
        after.parent.description !== nextDescription ||
        after.parent.source !== before.parent.source ||
        after.parent.created_at !== before.parent.created_at ||
        after.parent.archived_at !== null ||
        after.parent.updated_at !== updatedAt ||
        !sameMembers(after.members, desiredRows) ||
        !sameLinked(finalLinked, locked.linked)
      )
        fail(409, "The reading list changed while the save was being verified.");
      this.#verifyDesiredLinked(after, desiredMembers);
      return after.value;
    });
  }

  async setArchived(
    id: string,
    expectedRevision: string,
    archived: boolean,
    authorize: ComicReadingListAuthorize
  ): Promise<ComicReadingListSnapshot> {
    if (!/^[a-f0-9]{64}$/.test(expectedRevision) || typeof archived !== "boolean")
      fail(400, "A current reading-list revision and archive state are required.");
    return this.db.transaction().execute(async (trx) => {
      await authorize(trx);
      const before = await this.#loadSnapshot(trx, id, true);
      if (before.value.revision !== expectedRevision)
        fail(
          409,
          "The reading list changed after review. Refresh it and review the current values."
        );
      if ((before.parent.archived_at !== null) === archived) return before.value;
      const updatedAt = nextTimestamp(before.parent.updated_at);
      const archivedAt = archived ? updatedAt : null;
      await authorize(trx);
      if ((await this.#loadSnapshot(trx, id)).value.revision !== expectedRevision)
        fail(409, "Reading-list membership or linked issue identity changed during review.");
      let claim = trx
        .updateTable("comic_reading_lists")
        .set({ archived_at: archivedAt, updated_at: updatedAt })
        .where("id", "=", id)
        .where("updated_at", "=", before.parent.updated_at)
        .where("name", "=", before.parent.name)
        .where("source", "=", before.parent.source)
        .where("created_at", "=", before.parent.created_at);
      claim =
        before.parent.archived_at === null
          ? claim.where("archived_at", "is", null)
          : claim.where("archived_at", "=", before.parent.archived_at);
      claim =
        before.parent.description === null
          ? claim.where("description", "is", null)
          : claim.where("description", "=", before.parent.description);
      if (asCount((await claim.executeTakeFirst()).numUpdatedRows) !== 1)
        fail(409, "The reading list changed while its lifecycle was being saved.");
      await authorize(trx);
      const after = await this.#loadSnapshot(trx, id);
      if (
        JSON.stringify(after.parent) !==
          JSON.stringify({ ...before.parent, archived_at: archivedAt, updated_at: updatedAt }) ||
        !sameMembers(after.members, before.members) ||
        !sameLinked(after.linked, before.linked)
      )
        fail(409, "The reading list changed while its lifecycle was being verified.");
      return after.value;
    });
  }

  async deleteArchived(
    id: string,
    expectedRevision: string,
    confirmationName: string,
    actorId: string,
    authorize: ComicReadingListAuthorize
  ): Promise<{ id: string; previousRevision: string; memberCount: number }> {
    if (!/^[a-f0-9]{64}$/.test(expectedRevision))
      fail(400, "A current reading-list revision is required.");
    if (
      typeof confirmationName !== "string" ||
      !confirmationName.trim() ||
      utf8Bytes(confirmationName) > COMIC_READING_LIST_LIMITS.maxNameBytes
    )
      fail(400, "Enter the exact reading-list name to confirm permanent removal.");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(actorId))
      fail(400, "A current server-owned actor identity is required.");

    return this.db.transaction().execute(async (trx) => {
      await authorize(trx);
      const before = await this.#loadSnapshot(trx, id, true);
      if (before.value.revision !== expectedRevision)
        fail(
          409,
          "The reading list changed after review. Refresh it and review the current values."
        );
      if (before.parent.archived_at === null)
        fail(409, "Only archived reading lists can be permanently removed.");
      if (before.parent.name !== confirmationName)
        fail(409, "The confirmation name does not match the reviewed reading list.");
      if ([...before.linked.values()].some((evidence) => evidence.state !== "valid"))
        fail(409, "A linked issue identity is ambiguous; resolve it before removing this list.");

      await authorize(trx);
      const current = await this.#loadSnapshot(trx, id, true);
      if (
        current.value.revision !== expectedRevision ||
        JSON.stringify(current.parent) !== JSON.stringify(before.parent) ||
        !sameMembers(current.members, before.members) ||
        !sameLinked(current.linked, before.linked) ||
        [...current.linked.values()].some((evidence) => evidence.state !== "valid")
      )
        fail(409, "Reading-list membership or linked issue identity changed during review.");

      const memberCount = current.members.length;
      const removedMembers = await trx
        .deleteFrom("comic_reading_list_items")
        .where("list_id", "=", id)
        .executeTakeFirst();
      if (asCount(removedMembers.numDeletedRows) !== memberCount)
        fail(409, "Reading-list membership changed while removal was being applied.");

      const removedParent = await trx
        .deleteFrom("comic_reading_lists")
        .where("id", "=", current.parent.id)
        .where("name", "=", current.parent.name)
        .where("source", "=", current.parent.source)
        .where("created_at", "=", current.parent.created_at)
        .where("updated_at", "=", current.parent.updated_at)
        .where("archived_at", "=", current.parent.archived_at)
        .$if(current.parent.description === null, (query) => query.where("description", "is", null))
        .$if(current.parent.description !== null, (query) =>
          query.where("description", "=", current.parent.description!)
        )
        .executeTakeFirst();
      if (asCount(removedParent.numDeletedRows) !== 1)
        fail(409, "The reading list changed while removal was being applied.");

      const eventId = randomUUID();
      const occurredAt = new Date().toISOString();
      const resourceRef = `comic-reading-list:${id}`;
      const payload = JSON.stringify({
        actorId,
        previousRevision: expectedRevision,
        memberCount,
        source: current.parent.source,
        archivedAt: current.parent.archived_at,
      });
      if (Buffer.byteLength(payload, "utf8") > 1024)
        fail(413, "Reading-list removal audit evidence exceeds its size limit.");
      await trx
        .insertInto("events")
        .values({
          id: eventId,
          type: "comics.reading-list.deleted",
          occurred_at: occurredAt,
          correlation_id: null,
          resource_ref: resourceRef,
          job_id: null,
          payload,
        })
        .execute();

      await authorize(trx);
      const [remainingParent, remainingMembers, audit, finalLinked] = await Promise.all([
        trx.selectFrom("comic_reading_lists").select("id").where("id", "=", id).execute(),
        trx
          .selectFrom("comic_reading_list_items")
          .select("list_id")
          .where("list_id", "=", id)
          .execute(),
        trx.selectFrom("events").selectAll().where("id", "=", eventId).executeTakeFirst(),
        this.#loadLinkedEvidence(trx, [...current.linked.keys()]),
      ]);
      if (
        remainingParent.length !== 0 ||
        remainingMembers.length !== 0 ||
        !sameLinked(finalLinked, current.linked) ||
        !audit ||
        audit.type !== "comics.reading-list.deleted" ||
        audit.resource_ref !== resourceRef ||
        audit.correlation_id !== null ||
        audit.job_id !== null ||
        audit.payload !== payload ||
        audit.occurred_at !== occurredAt
      )
        fail(409, "Reading-list removal could not be verified; no changes were retained.");

      return { id, previousRevision: expectedRevision, memberCount };
    });
  }

  async #loadSnapshot(db: Db, id: string, lockParent = false): Promise<HydratedSnapshot> {
    const bounds = await db
      .selectFrom("comic_reading_lists")
      .select([
        sql<number>`octet_length(id)`.as("id_bytes"),
        sql<number>`octet_length(name)`.as("name_bytes"),
        sql<number>`coalesce(octet_length(description), 0)`.as("description_bytes"),
        sql<number>`octet_length(source)`.as("source_bytes"),
        sql<number>`octet_length(created_at)`.as("created_bytes"),
        sql<number>`octet_length(updated_at)`.as("updated_bytes"),
        sql<number>`coalesce(octet_length(archived_at), 0)`.as("archived_bytes"),
      ])
      .where("id", "=", id)
      .executeTakeFirst();
    if (!bounds) fail(404, "Reading list not found.");
    if (
      asCount(bounds.id_bytes) > COMIC_READING_LIST_LIMITS.maxIdentityIdBytes ||
      asCount(bounds.name_bytes) > COMIC_READING_LIST_LIMITS.maxNameBytes ||
      asCount(bounds.description_bytes) > COMIC_READING_LIST_LIMITS.maxDescriptionBytes ||
      asCount(bounds.source_bytes) > COMIC_READING_LIST_LIMITS.maxSourceBytes ||
      asCount(bounds.created_bytes) > COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes ||
      asCount(bounds.updated_bytes) > COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes ||
      asCount(bounds.archived_bytes) > COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes
    )
      fail(413, "Reading-list metadata exceeds the bounded inspection limit.");

    const stats = await db
      .selectFrom("comic_reading_list_items")
      .select([
        sql<number>`count(*)`.as("member_count"),
        sql<number>`coalesce(sum(octet_length(series_title) + octet_length(issue_identifier) + coalesce(octet_length(issue_identity_id), 0) + octet_length(cast(position as text))), 0)`.as(
          "member_bytes"
        ),
        sql<number>`coalesce(max(octet_length(series_title)), 0)`.as("max_series_bytes"),
        sql<number>`coalesce(max(octet_length(issue_identifier)), 0)`.as("max_issue_bytes"),
        sql<number>`coalesce(max(coalesce(octet_length(issue_identity_id), 0)), 0)`.as(
          "max_id_bytes"
        ),
        sql<number>`coalesce(max(case when ${validPosition(db, "position")} then 0 else 1 end), 0)`.as(
          "invalid_position"
        ),
      ])
      .where("list_id", "=", id)
      .executeTakeFirstOrThrow();
    const memberCount = asCount(stats.member_count);
    const memberBytes = asCount(stats.member_bytes);
    if (
      memberCount > COMIC_READING_LIST_LIMITS.maxItems ||
      memberBytes > COMIC_READING_LIST_LIMITS.maxAggregateBytes ||
      asCount(stats.invalid_position) !== 0 ||
      asCount(stats.max_series_bytes) > COMIC_READING_LIST_LIMITS.maxSeriesTitleBytes ||
      asCount(stats.max_issue_bytes) > COMIC_READING_LIST_LIMITS.maxIssueIdentifierBytes ||
      asCount(stats.max_id_bytes) > COMIC_READING_LIST_LIMITS.maxIdentityIdBytes
    )
      fail(413, "Reading-list membership exceeds the bounded inspection limit.");

    let parentQuery = db
      .selectFrom("comic_reading_lists")
      .select(["id", "name", "description", "source", "created_at", "updated_at", "archived_at"])
      .where("id", "=", id)
      .where(sql<boolean>`octet_length(id) <= ${COMIC_READING_LIST_LIMITS.maxIdentityIdBytes}`)
      .where(sql<boolean>`octet_length(name) <= ${COMIC_READING_LIST_LIMITS.maxNameBytes}`)
      .where(
        sql<boolean>`coalesce(octet_length(description), 0) <= ${COMIC_READING_LIST_LIMITS.maxDescriptionBytes}`
      )
      .where(sql<boolean>`octet_length(source) <= ${COMIC_READING_LIST_LIMITS.maxSourceBytes}`)
      .where(
        sql<boolean>`octet_length(created_at) <= ${COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes}`
      )
      .where(
        sql<boolean>`octet_length(updated_at) <= ${COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes}`
      )
      .where(
        sql<boolean>`coalesce(octet_length(archived_at), 0) <= ${COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes}`
      );
    if (lockParent && isPostgresDb(db)) parentQuery = parentQuery.forUpdate();
    const parent = await parentQuery.executeTakeFirst();
    if (!parent) fail(409, "Reading-list metadata changed during inspection. Refresh the list.");
    const parentBytes = assertParentValue(parent);
    let memberQuery = db
      .selectFrom("comic_reading_list_items")
      .select(["position", "issue_identity_id", "series_title", "issue_identifier", "cbl_volume_year"])
      .where("list_id", "=", id)
      .where(validPosition(db, "position"))
      .where(
        sql<boolean>`octet_length(series_title) <= ${COMIC_READING_LIST_LIMITS.maxSeriesTitleBytes}`
      )
      .where(
        sql<boolean>`octet_length(issue_identifier) <= ${COMIC_READING_LIST_LIMITS.maxIssueIdentifierBytes}`
      )
      .where(
        sql<boolean>`coalesce(octet_length(issue_identity_id), 0) <= ${COMIC_READING_LIST_LIMITS.maxIdentityIdBytes}`
      )
      .where(
        sql<boolean>`(select count(*) from comic_reading_list_items m where m.list_id = ${id}) <= ${COMIC_READING_LIST_LIMITS.maxItems}`
      )
      .where(
        sql<boolean>`coalesce((select sum(octet_length(m.series_title) + octet_length(m.issue_identifier) + coalesce(octet_length(m.issue_identity_id), 0) + octet_length(cast(m.position as text))) from comic_reading_list_items m where m.list_id = ${id}), 0) <= ${COMIC_READING_LIST_LIMITS.maxAggregateBytes - parentBytes}`
      )
      .orderBy("position", "asc")
      .limit(COMIC_READING_LIST_LIMITS.maxItems + 1);
    if (lockParent && isPostgresDb(db)) memberQuery = memberQuery.forUpdate();
    const members = await memberQuery.execute();
    if (members.length !== memberCount)
      fail(409, "Reading-list membership changed during inspection. Refresh the list.");

    const hydratedParent: RawParent = {
      id: parent.id,
      name: parent.name,
      description: parent.description,
      source: parent.source,
      created_at: parent.created_at,
      updated_at: parent.updated_at,
      archived_at: parent.archived_at,
    };
    let hydratedBytes = assertParentValue(hydratedParent);
    for (const member of members) hydratedBytes += assertMemberValues(member);
    if (hydratedBytes > COMIC_READING_LIST_LIMITS.maxAggregateBytes)
      fail(413, "Reading-list data exceeds the bounded inspection payload.");

    const issueIds = [
      ...new Set(
        members
          .map((member) => member.issue_identity_id)
          .filter((value): value is string => value !== null)
      ),
    ];
    const linked = await this.#loadLinkedEvidence(
      db,
      issueIds,
      lockParent,
      COMIC_READING_LIST_LIMITS.maxAggregateBytes - hydratedBytes
    );
    for (const evidence of linked.values()) hydratedBytes += linkedEvidenceBytes(evidence);
    if (hydratedBytes > COMIC_READING_LIST_LIMITS.maxAggregateBytes)
      fail(413, "Reading-list data exceeds the bounded inspection payload.");

    const canonicalMembers = members.map((member) => ({
      position: member.position,
      issueIdentityId: member.issue_identity_id,
      seriesTitle: member.series_title,
      issueIdentifier: member.issue_identifier,
    }));
    const evidenceForRevision = [...linked.values()].sort((left, right) =>
      left.identityId.localeCompare(right.identityId)
    );
    const revision = createHash("sha256")
      .update(
        JSON.stringify({
          version: 1,
          parent: hydratedParent,
          members: members.map((member) => ({
            volumeYear: member.cbl_volume_year,
            position: member.position,
            issueIdentityId: member.issue_identity_id,
            seriesTitle: member.series_title,
            issueIdentifier: member.issue_identifier,
          })),
          linked: evidenceForRevision,
        })
      )
      .digest("hex");
    return {
      parent: hydratedParent,
      members,
      linked,
      value: {
        id: hydratedParent.id,
        name: hydratedParent.name,
        description: hydratedParent.description,
        source: hydratedParent.source,
        createdAt: hydratedParent.created_at,
        updatedAt: hydratedParent.updated_at,
        archivedAt: hydratedParent.archived_at,
        revision,
        items: canonicalMembers.map((member) => {
          const evidence = member.issueIdentityId ? linked.get(member.issueIdentityId) : undefined;
          return {
            ...member,
            linkedIssue: member.issueIdentityId
              ? {
                  state: evidence?.state ?? "invalid",
                  identityId: member.issueIdentityId,
                  seriesIdentityId: evidence?.seriesIdentityId ?? null,
                  seriesTitle: evidence?.seriesTitle ?? null,
                  issueIdentifier: evidence?.issueIdentifier ?? null,
                }
              : null,
          };
        }),
      },
    };
  }

  async #loadLinkedEvidence(
    db: Db,
    ids: string[],
    lock = false,
    maxBytes: number = COMIC_READING_LIST_LIMITS.maxAggregateBytes
  ): Promise<Map<string, LinkedIssueEvidence>> {
    if (ids.length > COMIC_READING_LIST_LIMITS.maxItems)
      fail(413, "Too many linked issue identities for bounded inspection.");
    const result = new Map<string, LinkedIssueEvidence>();
    for (const id of ids) {
      checkCell(id, COMIC_READING_LIST_LIMITS.maxIdentityIdBytes, "Issue identity ID");
      result.set(id, {
        identityId: id,
        rowPresent: false,
        issueIdentityKind: null,
        issueIdentityCreatedAt: null,
        issueIdentityUpdatedAt: null,
        seriesIdentityId: null,
        seriesIdentityKind: null,
        seriesIdentityCreatedAt: null,
        seriesIdentityUpdatedAt: null,
        seriesTitle: null,
        issueIdentifier: null,
        issueTitle: null,
        issueUpdatedAt: null,
        seriesUpdatedAt: null,
        state: "invalid",
      });
    }
    if (!ids.length) return result;

    if (lock && isPostgresDb(db)) {
      const issueRows = await db
        .selectFrom("comic_issues")
        .select([
          "identity_id",
          sql<
            string | null
          >`case when octet_length(series_identity_id) <= 64 then series_identity_id else null end`.as(
            "series_identity_id"
          ),
        ])
        .where("identity_id", "in", ids)
        .forShare()
        .execute();
      if (issueRows.some((row) => row.series_identity_id === null))
        fail(413, "Issue parent exceeds the inspection bound.");
      const seriesIds = [...new Set(issueRows.map((row) => row.series_identity_id!))];
      if (seriesIds.length)
        await db
          .selectFrom("comic_series")
          .select("identity_id")
          .where("identity_id", "in", seriesIds)
          .forShare()
          .execute();
      await db
        .selectFrom("media_identities")
        .select("id")
        .where("id", "in", [...new Set([...ids, ...seriesIds])])
        .forShare()
        .execute();
    }

    const measured = await db
      .selectFrom("comic_issues")
      .leftJoin(
        "media_identities as issue_identity",
        "issue_identity.id",
        "comic_issues.identity_id"
      )
      .leftJoin("comic_series", "comic_series.identity_id", "comic_issues.series_identity_id")
      .leftJoin(
        "media_identities as series_identity",
        "series_identity.id",
        "comic_series.identity_id"
      )
      .select([
        "comic_issues.identity_id as identity_id",
        textStorage(db, [
          "comic_issues.identity_id",
          "comic_issues.series_identity_id",
          "comic_issues.issue_identifier",
          "comic_issues.updated_at",
          "comic_issues.title",
          "issue_identity.kind",
          "issue_identity.created_at",
          "issue_identity.updated_at",
          "comic_series.title",
          "comic_series.updated_at",
          "series_identity.kind",
          "series_identity.created_at",
          "series_identity.updated_at",
        ]).as("valid_text_storage"),
        sql<number>`coalesce(octet_length(comic_issues.identity_id), 0)`.as("identity_id_bytes"),
        sql<number>`coalesce(octet_length(comic_issues.series_identity_id), 0)`.as(
          "series_id_bytes"
        ),
        sql<number>`coalesce(octet_length(comic_issues.issue_identifier), 0)`.as(
          "issue_identifier_bytes"
        ),
        sql<number>`coalesce(octet_length(comic_issues.updated_at), 0)`.as("issue_updated_bytes"),
        sql<number>`coalesce(octet_length(comic_issues.title), 0)`.as("issue_title_bytes"),
        sql<number>`coalesce(octet_length(issue_identity.kind), 0)`.as("issue_kind_bytes"),
        sql<number>`coalesce(octet_length(issue_identity.created_at), 0)`.as("issue_created_bytes"),
        sql<number>`coalesce(octet_length(issue_identity.updated_at), 0)`.as(
          "issue_identity_updated_bytes"
        ),
        sql<number>`coalesce(octet_length(comic_series.title), 0)`.as("series_title_bytes"),
        sql<number>`coalesce(octet_length(comic_series.updated_at), 0)`.as("series_updated_bytes"),
        sql<number>`coalesce(octet_length(series_identity.kind), 0)`.as("series_kind_bytes"),
        sql<number>`coalesce(octet_length(series_identity.created_at), 0)`.as(
          "series_created_bytes"
        ),
        sql<number>`coalesce(octet_length(series_identity.updated_at), 0)`.as(
          "series_identity_updated_bytes"
        ),
      ])
      .where("comic_issues.identity_id", "in", ids)
      .limit(COMIC_READING_LIST_LIMITS.maxItems + 1)
      .execute();
    if (measured.length > COMIC_READING_LIST_LIMITS.maxItems)
      fail(413, "Linked issue evidence exceeds the bounded inspection limit.");
    let evidenceBytes = ids.reduce((bytes, id) => bytes + utf8Bytes(id), 0);
    for (const row of measured) {
      if (!row.valid_text_storage)
        fail(413, "Linked issue identity evidence contains non-text cells.");
      for (const [bytes, max] of [
        [row.series_id_bytes, COMIC_READING_LIST_LIMITS.maxIdentityIdBytes],
        [row.issue_identifier_bytes, COMIC_READING_LIST_LIMITS.maxIssueIdentifierBytes],
        [row.issue_updated_bytes, COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes],
        [row.issue_title_bytes, COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes],
        [row.issue_kind_bytes, COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes],
        [row.issue_created_bytes, COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes],
        [row.issue_identity_updated_bytes, COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes],
        [row.series_title_bytes, COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes],
        [row.series_updated_bytes, COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes],
        [row.series_kind_bytes, COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes],
        [row.series_created_bytes, COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes],
        [row.series_identity_updated_bytes, COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes],
      ] as const) {
        const size = asCount(bytes);
        if (size > max)
          fail(413, "Linked issue identity evidence exceeds the bounded inspection limit.");
        evidenceBytes += size;
      }
    }
    if (evidenceBytes > maxBytes)
      fail(413, "Linked issue identity evidence exceeds the bounded inspection payload.");

    const rows = await db
      .selectFrom("comic_issues")
      .leftJoin(
        "media_identities as issue_identity",
        "issue_identity.id",
        "comic_issues.identity_id"
      )
      .leftJoin("comic_series", "comic_series.identity_id", "comic_issues.series_identity_id")
      .leftJoin(
        "media_identities as series_identity",
        "series_identity.id",
        "comic_series.identity_id"
      )
      .select([
        "comic_issues.identity_id as identity_id",
        "comic_issues.series_identity_id as series_identity_id",
        "comic_issues.issue_identifier as issue_identifier",
        "comic_issues.title as issue_title",
        "comic_issues.updated_at as issue_updated_at",
        "issue_identity.kind as issue_identity_kind",
        "issue_identity.created_at as issue_identity_created_at",
        "issue_identity.updated_at as issue_identity_updated_at",
        "comic_series.title as series_title",
        "comic_series.updated_at as series_updated_at",
        "series_identity.kind as series_identity_kind",
        "series_identity.created_at as series_identity_created_at",
        "series_identity.updated_at as series_identity_updated_at",
      ])
      .where("comic_issues.identity_id", "in", ids)
      .where(
        sql<boolean>`coalesce(octet_length(comic_issues.identity_id), 0) <= ${COMIC_READING_LIST_LIMITS.maxIdentityIdBytes}`
      )
      .where(
        sql<boolean>`coalesce(octet_length(comic_issues.series_identity_id), 0) <= ${COMIC_READING_LIST_LIMITS.maxIdentityIdBytes}`
      )
      .where(
        sql<boolean>`coalesce(octet_length(comic_issues.issue_identifier), 0) <= ${COMIC_READING_LIST_LIMITS.maxIssueIdentifierBytes}`
      )
      .where(
        sql<boolean>`coalesce(octet_length(comic_issues.updated_at), 0) <= ${COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes}`
      )
      .where(
        sql<boolean>`coalesce(octet_length(comic_issues.title), 0) <= ${COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes}`
      )
      .where(
        sql<boolean>`coalesce(octet_length(issue_identity.kind), 0) <= ${COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes}`
      )
      .where(
        sql<boolean>`coalesce(octet_length(issue_identity.created_at), 0) <= ${COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes}`
      )
      .where(
        sql<boolean>`coalesce(octet_length(issue_identity.updated_at), 0) <= ${COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes}`
      )
      .where(
        sql<boolean>`coalesce(octet_length(comic_series.title), 0) <= ${COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes}`
      )
      .where(
        sql<boolean>`coalesce(octet_length(comic_series.updated_at), 0) <= ${COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes}`
      )
      .where(
        sql<boolean>`coalesce(octet_length(series_identity.kind), 0) <= ${COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes}`
      )
      .where(
        sql<boolean>`coalesce(octet_length(series_identity.created_at), 0) <= ${COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes}`
      )
      .where(
        sql<boolean>`coalesce(octet_length(series_identity.updated_at), 0) <= ${COMIC_READING_LIST_LIMITS.maxIssueEvidenceCellBytes}`
      )
      .where(linkedEvidenceWithinLimit(ids, maxBytes))
      .limit(COMIC_READING_LIST_LIMITS.maxItems + 1)
      .execute();
    if (rows.length !== measured.length)
      fail(409, "Linked issue identity changed during inspection. Refresh the reading list.");
    for (const row of rows) {
      const evidence: LinkedIssueEvidence = {
        identityId: row.identity_id,
        rowPresent: true,
        issueIdentityKind: row.issue_identity_kind,
        issueIdentityCreatedAt: row.issue_identity_created_at,
        issueIdentityUpdatedAt: row.issue_identity_updated_at,
        seriesIdentityId: row.series_identity_id,
        seriesIdentityKind: row.series_identity_kind,
        seriesIdentityCreatedAt: row.series_identity_created_at,
        seriesIdentityUpdatedAt: row.series_identity_updated_at,
        seriesTitle: row.series_title,
        issueIdentifier: row.issue_identifier,
        issueTitle: row.issue_title,
        issueUpdatedAt: row.issue_updated_at,
        seriesUpdatedAt: row.series_updated_at,
        state:
          row.issue_identity_kind === "comic-issue" &&
          row.series_identity_kind === "comic-series" &&
          row.series_title !== null
            ? "valid"
            : "invalid",
      };
      linkedEvidenceBytes(evidence);
      result.set(row.identity_id, evidence);
    }
    return result;
  }

  async #desiredMembers(
    trx: Db,
    before: HydratedSnapshot,
    input: ComicReadingListMemberChange[]
  ): Promise<DesiredMember[]> {
    if (input.length > COMIC_READING_LIST_LIMITS.maxItems)
      fail(413, "A reading list can contain at most 500 items.");
    const desired: DesiredMember[] = [];
    const usedPositions = new Set<number>();
    const issueIds = input
      .filter((member) => member.kind === "issue")
      .map((member) => member.issueId);
    const newIssues = await this.#loadLinkedEvidence(trx, [...new Set(issueIds)], true);
    for (const member of input) {
      if (member.kind === "existing") {
        if (!Number.isInteger(member.position) || usedPositions.has(member.position))
          fail(422, "Existing list members must refer to distinct reviewed positions.");
        usedPositions.add(member.position);
        const original = before.members.find((item) => item.position === member.position);
        if (
          !original ||
          !sameMember(original, {
            issue_identity_id: member.issueIdentityId,
            series_title: member.seriesTitle,
            issue_identifier: member.issueIdentifier,
          })
        )
          fail(409, "A member no longer matches the reviewed reading-list snapshot.");
        const linked = original.issue_identity_id
          ? before.linked.get(original.issue_identity_id)
          : undefined;
        if (original.issue_identity_id && linked?.state !== "valid")
          fail(
            409,
            "A linked issue identity changed. Refresh the list and choose a current issue."
          );
        desired.push({
          value: {
            cbl_volume_year: original.cbl_volume_year ?? null,
            issue_identity_id: original.issue_identity_id,
            series_title: original.series_title,
            issue_identifier: original.issue_identifier,
          },
          existing: true,
          canonicalKey: pairKey(
            linked?.seriesTitle ?? original.series_title,
            linked?.issueIdentifier ?? original.issue_identifier
          ),
        });
        continue;
      }
      if (member.kind === "descriptor") {
        const seriesTitle = this.#validateDescriptor(
          member.seriesTitle,
          COMIC_READING_LIST_LIMITS.maxSeriesTitleBytes,
          "Series title"
        );
        const issueIdentifier = this.#validateDescriptor(
          member.issueIdentifier,
          COMIC_READING_LIST_LIMITS.maxIssueIdentifierBytes,
          "Issue identifier"
        );
        desired.push({
          value: {
            issue_identity_id: null,
            series_title: seriesTitle,
            issue_identifier: issueIdentifier,
          },
          existing: false,
          canonicalKey: pairKey(seriesTitle, issueIdentifier),
        });
        continue;
      }
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          member.issueId
        )
      )
        fail(422, "Choose an exact current Comic Issue identity.");
      const linked = newIssues.get(member.issueId);
      if (!linked || linked.state !== "valid" || !linked.seriesTitle || !linked.issueIdentifier)
        fail(422, "The selected identity is missing, foreign or no longer a Comic Issue.");
      if (!member.expectedIssueRevision || member.expectedIssueRevision !== issueRevision(linked))
        fail(409, "The selected issue changed since review; search and select it again.");
      const seriesTitle = this.#validateDescriptor(
        linked.seriesTitle,
        COMIC_READING_LIST_LIMITS.maxSeriesTitleBytes,
        "Current series title"
      );
      const issueIdentifier = this.#validateDescriptor(
        linked.issueIdentifier,
        COMIC_READING_LIST_LIMITS.maxIssueIdentifierBytes,
        "Current issue identifier"
      );
      desired.push({
        value: {
          issue_identity_id: member.issueId,
          series_title: seriesTitle,
          issue_identifier: issueIdentifier,
        },
        existing: false,
        canonicalKey: pairKey(seriesTitle, issueIdentifier),
        issueRevision: issueRevision(linked),
      });
    }

    const references = new Map<string, boolean[]>();
    const identities = new Map<string, boolean[]>();
    for (const item of desired) {
      references.set(item.canonicalKey, [
        ...(references.get(item.canonicalKey) ?? []),
        item.existing,
      ]);
      if (item.value.issue_identity_id) {
        const key = item.value.issue_identity_id;
        identities.set(key, [...(identities.get(key) ?? []), item.existing]);
      }
    }
    for (const group of [...references.values(), ...identities.values()])
      if (group.length > 1 && group.some((existing) => !existing))
        fail(422, "The change introduces a duplicate issue reference.");

    let bytes = 0;
    for (const [position, item] of desired.entries())
      bytes += assertMemberValues({ position, ...item.value });
    if (bytes > COMIC_READING_LIST_LIMITS.maxAggregateBytes)
      fail(413, "The proposed membership exceeds the bounded inspection payload.");
    return desired;
  }

  #verifyDesiredLinked(after: HydratedSnapshot, desired: DesiredMember[] | null): void {
    if (!desired) return;
    const expected = new Map<string, string>();
    for (const member of desired) {
      if (!member.value.issue_identity_id || member.existing) continue;
      expected.set(member.value.issue_identity_id, member.canonicalKey);
    }
    for (const [id, canonical] of expected) {
      const evidence = after.linked.get(id);
      if (
        !evidence ||
        evidence.state !== "valid" ||
        pairKey(evidence.seriesTitle ?? "", evidence.issueIdentifier ?? "") !== canonical ||
        desired.find((member) => member.value.issue_identity_id === id && !member.existing)
          ?.issueRevision !== issueRevision(evidence)
      )
        fail(409, "A selected issue identity changed while the list was being saved.");
    }
  }

  #validateName(value: string): string {
    if (typeof value !== "string" || !value.trim()) fail(422, "A reading-list name is required.");
    checkCell(value, COMIC_READING_LIST_LIMITS.maxNameBytes, "Reading-list name");
    return value;
  }

  #validateDescriptor(value: string, maxBytes: number, label: string): string {
    if (typeof value !== "string" || !value.trim()) fail(422, `${label} is required.`);
    checkCell(value, maxBytes, label);
    return value;
  }
}
