import { randomUUID } from "node:crypto";
import type {
  Db,
  MediaCollectionChangeOperation,
  MediaCollectionChangesTable,
  MediaCollectionDomain,
  MediaCollectionMembersTable,
  MediaCollectionsTable,
  MediaCollectionMonitorMode,
} from "@mediarr/database";
import { nowIso, sql } from "@mediarr/database";
import { IdentityRepository } from "./identity.js";

export const MEDIA_COLLECTION_DOMAINS = ["movie", "series", "anime"] as const;
export const MEDIA_COLLECTION_MONITOR_MODES = ["all", "future-only", "none"] as const;

export interface MediaCollectionMemberInput {
  resourceRef: string;
  memberIdentityId?: string | null;
  title: string;
  year?: number | null;
}

export interface MediaCollectionMember {
  id: string;
  position: number;
  resourceRef: string;
  memberIdentityId: string | null;
  title: string;
  year: number | null;
}

export interface MediaCollection {
  identityId: string;
  /** Monotonic aggregate revision used by clients and workers to fence stale writes. */
  revision: number;
  domain: MediaCollectionDomain;
  title: string;
  sortTitle: string;
  description: string | null;
  provider: string | null;
  externalRef: string | null;
  monitored: boolean;
  monitorMode: MediaCollectionMonitorMode;
  policy: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  deletedBy: string | null;
  lastRefreshAt: string | null;
  lastRefreshError: string | null;
  members: MediaCollectionMember[];
}

export interface MediaCollectionListItem extends Omit<MediaCollection, "members"> {
  memberCount: number;
}

export interface MediaCollectionChange {
  id: string;
  operation: MediaCollectionChangeOperation;
  createdAt: string;
  createdBy: string | null;
  undoneAt: string | null;
  undoneBy: string | null;
}

/** A collection was changed after the caller read the aggregate; retry from a fresh view. */
export class MediaCollectionConflictError extends Error {
  constructor(message = "collection changed; reload before applying another change") {
    super(message);
    this.name = "MediaCollectionConflictError";
  }
}

interface CollectionConfigSnapshot {
  domain: MediaCollectionDomain;
  title: string;
  sortTitle: string;
  description: string | null;
  provider: string | null;
  externalRef: string | null;
  monitored: number;
  monitorMode: MediaCollectionMonitorMode;
  policy: string;
  deletedAt: string | null;
  deletedBy: string | null;
  lastRefreshAt: string | null;
  lastRefreshError: string | null;
}

interface MemberSnapshot {
  position: number;
  resourceRef: string;
  memberIdentityId: string | null;
  title: string;
  year: number | null;
}

function clean(value: string, label: string, max: number): string {
  const result = value.trim();
  if (!result) throw new Error(`${label} is required`);
  if (result.length > max) throw new Error(`${label} exceeds ${max} characters`);
  if (result.includes("\0")) throw new Error(`${label} contains an invalid character`);
  return result;
}

function optionalText(value: string | null | undefined, label: string, max: number): string | null {
  if (value == null || value.trim() === "") return null;
  return clean(value, label, max);
}

function validateProviderReference(provider: string | null, externalRef: string | null): void {
  if (externalRef && !provider) throw new Error("an external reference requires a provider");
  // TMDB ids are path components in the governed provider adapter. Keep this constraint at the
  // aggregate boundary so a browser/API caller cannot turn a refresh into an arbitrary URL path.
  if (provider === "tmdb" && externalRef && !/^\d{1,16}$/.test(externalRef)) {
    throw new Error("TMDB collection references must be numeric");
  }
}

function memberKindFor(domain: MediaCollectionDomain): "movie" | "series" {
  return domain === "movie" ? "movie" : "series";
}

function normalizeMembers(
  domain: MediaCollectionDomain,
  members: readonly MediaCollectionMemberInput[]
): MemberSnapshot[] {
  if (members.length > 5000) throw new Error("a collection cannot contain more than 5,000 members");
  const expectedKind = memberKindFor(domain);
  const seen = new Set<string>();
  return members.map((input, position) => {
    const resourceRef = clean(input.resourceRef, "member resource reference", 300);
    const match = /^([^:]+):(.+)$/.exec(resourceRef);
    if (!match || match[1] !== expectedKind || !match[2]!.trim()) {
      throw new Error(`collection ${domain} members must use ${expectedKind}:<identity> references`);
    }
    if (seen.has(resourceRef)) throw new Error(`collection contains duplicate member ${resourceRef}`);
    seen.add(resourceRef);
    const parsedIdentityId = match[2]!.trim();
    const memberIdentityId = input.memberIdentityId ?? parsedIdentityId;
    if (memberIdentityId !== parsedIdentityId) {
      throw new Error(`member identity does not match resource reference ${resourceRef}`);
    }
    const title = clean(input.title, "member title", 300);
    if (input.year != null && (!Number.isInteger(input.year) || input.year < 1000 || input.year > 9999)) {
      throw new Error(`member year is invalid for ${resourceRef}`);
    }
    return {
      position,
      resourceRef,
      memberIdentityId,
      title,
      year: input.year ?? null,
    };
  });
}

async function assertMemberIdentities(
  db: Db,
  domain: MediaCollectionDomain,
  members: readonly MemberSnapshot[]
): Promise<void> {
  if (members.length === 0) return;
  const identityIds = members.map((member) => member.memberIdentityId!).filter(Boolean);
  const table = domain === "movie" ? "movies" : "series";
  const rows = await db
    .selectFrom(table)
    .select("identity_id")
    .where("identity_id", "in", identityIds)
    .execute();
  const existing = new Set(rows.map((row) => row.identity_id));
  const missing = identityIds.filter((identityId) => !existing.has(identityId));
  if (missing.length > 0) {
    throw new Error(`collection contains unknown ${domain} member ${missing[0]}`);
  }
}

function configSnapshot(row: MediaCollectionsTable): CollectionConfigSnapshot {
  return {
    domain: row.domain,
    title: row.title,
    sortTitle: row.sort_title,
    description: row.description,
    provider: row.provider,
    externalRef: row.external_ref,
    monitored: row.monitored,
    monitorMode: row.monitor_mode,
    policy: row.policy,
    deletedAt: row.deleted_at,
    deletedBy: row.deleted_by,
    lastRefreshAt: row.last_refresh_at,
    lastRefreshError: row.last_refresh_error,
  };
}

function memberSnapshot(row: MediaCollectionMembersTable): MemberSnapshot {
  return {
    position: row.position,
    resourceRef: row.resource_ref,
    memberIdentityId: row.member_identity_id,
    title: row.title,
    year: row.year,
  };
}

function readPolicy(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function toMember(row: MediaCollectionMembersTable): MediaCollectionMember {
  return {
    id: row.id,
    position: row.position,
    resourceRef: row.resource_ref,
    memberIdentityId: row.member_identity_id,
    title: row.title,
    year: row.year,
  };
}

function toCollection(row: MediaCollectionsTable, members: MediaCollectionMembersTable[]): MediaCollection {
  return {
    identityId: row.identity_id,
    revision: row.revision,
    domain: row.domain,
    title: row.title,
    sortTitle: row.sort_title,
    description: row.description,
    provider: row.provider,
    externalRef: row.external_ref,
    monitored: row.monitored === 1,
    monitorMode: row.monitor_mode,
    policy: readPolicy(row.policy),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
    deletedBy: row.deleted_by,
    lastRefreshAt: row.last_refresh_at,
    lastRefreshError: row.last_refresh_error,
    members: members.map(toMember),
  };
}

/**
 * Shared collection aggregate for movie, series and anime relationships. A collection owns
 * membership only; deleting or refreshing it never deletes the referenced media. Every edit stores
 * a before-image so the operator can undo the last configuration or membership action.
 */
export class MediaCollectionRepository {
  constructor(private readonly db: Db) {}

  static resourceRef(identityId: string): string {
    return `collection:${identityId}`;
  }

  async create(input: {
    domain: MediaCollectionDomain;
    title: string;
    description?: string | null;
    provider?: string | null;
    externalRef?: string | null;
    monitored?: boolean;
    monitorMode?: MediaCollectionMonitorMode;
    policy?: Record<string, unknown>;
    members?: readonly MediaCollectionMemberInput[];
  }): Promise<string> {
    this.#validateDomain(input.domain);
    const title = clean(input.title, "collection title", 200);
    const description = optionalText(input.description, "collection description", 4000);
    const provider = optionalText(input.provider, "collection provider", 60);
    const externalRef = optionalText(input.externalRef, "collection external reference", 300);
    validateProviderReference(provider, externalRef);
    const monitorMode = input.monitorMode ?? "all";
    this.#validateMonitorMode(monitorMode);
    const members = normalizeMembers(input.domain, input.members ?? []);
    const write = async (trx: Db) => {
      const identityId = await new IdentityRepository(trx).create("collection");
      const now = nowIso();
      await trx
        .insertInto("media_collections")
        .values({
          identity_id: identityId,
          domain: input.domain,
          title,
          sort_title: title.toLowerCase(),
          description,
          provider,
          external_ref: externalRef,
          monitored: input.monitored ? 1 : 0,
          monitor_mode: monitorMode,
          policy: JSON.stringify(input.policy ?? {}),
          revision: 0,
          created_at: now,
          updated_at: now,
          deleted_at: null,
          deleted_by: null,
          last_refresh_at: null,
          last_refresh_error: null,
        })
        .execute();
      await assertMemberIdentities(trx, input.domain, members);
      if (provider && externalRef) {
        await new IdentityRepository(trx).setExternalAlias(identityId, {
          provider,
          namespace: "collection",
          value: externalRef,
        });
      }
      await this.#replaceMembers(trx, identityId, members, now);
      return identityId;
    };
    const id = this.db.isTransaction ? await write(this.db) : await this.db.transaction().execute(write);
    return id;
  }

  async list(options: {
    domain?: MediaCollectionDomain;
    query?: string;
    includeDeleted?: boolean;
    limit?: number;
    offset?: number;
  } = {}): Promise<{ items: MediaCollectionListItem[]; total: number }> {
    let base = this.db.selectFrom("media_collections").selectAll();
    if (!options.includeDeleted) base = base.where("deleted_at", "is", null);
    if (options.domain) base = base.where("domain", "=", options.domain);
    // D11: case-insensitive on both dialects, `%`/`_`/`\` matched literally via an explicit ESCAPE
    const titleMatch = options.query?.trim()
      ? sql<boolean>`lower(${sql.ref("sort_title")}) like ${`%${options.query.trim().toLowerCase().replace(/[%_\\]/g, (c) => `\\${c}`)}%`} escape '\\'`
      : null;
    if (titleMatch) base = base.where(titleMatch);
    const rows = await base
      .orderBy("sort_title")
      .limit(Math.max(1, Math.min(500, options.limit ?? 100)))
      .offset(Math.max(0, options.offset ?? 0))
      .execute();
    const totalRow = await this.db
      .selectFrom("media_collections")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .$if(!options.includeDeleted, (query) => query.where("deleted_at", "is", null))
      .$if(Boolean(options.domain), (query) => query.where("domain", "=", options.domain!))
      .$if(titleMatch !== null, (query) => query.where(titleMatch!))
      .executeTakeFirstOrThrow();
    const counts = rows.length
      ? await this.db
          .selectFrom("media_collection_members")
          .select((eb) => ["collection_identity_id", eb.fn.countAll<number>().as("n")])
          .where("collection_identity_id", "in", rows.map((row) => row.identity_id))
          .groupBy("collection_identity_id")
          .execute()
      : [];
    const countByCollection = new Map(counts.map((row) => [row.collection_identity_id, Number(row.n)]));
    return {
      items: rows.map((row) => ({
        ...toCollection(row, []),
        memberCount: countByCollection.get(row.identity_id) ?? 0,
      })),
      total: Number(totalRow.n),
    };
  }

  async get(identityId: string, options: { includeDeleted?: boolean } = {}): Promise<MediaCollection | null> {
    const row = await this.db
      .selectFrom("media_collections")
      .selectAll()
      .where("identity_id", "=", identityId)
      .$if(!options.includeDeleted, (query) => query.where("deleted_at", "is", null))
      .executeTakeFirst();
    if (!row) return null;
    const members = await this.db
      .selectFrom("media_collection_members")
      .selectAll()
      .where("collection_identity_id", "=", identityId)
      .orderBy("position")
      .execute();
    return toCollection(row, members);
  }

  async update(
    identityId: string,
    patch: {
      title?: string;
      description?: string | null;
      provider?: string | null;
      externalRef?: string | null;
      monitored?: boolean;
      monitorMode?: MediaCollectionMonitorMode;
      policy?: Record<string, unknown>;
    },
    createdBy: string | null = null,
    expectedRevision?: number
  ): Promise<MediaCollection | null> {
    if (patch.title !== undefined) patch.title = clean(patch.title, "collection title", 200);
    if (patch.description !== undefined) patch.description = optionalText(patch.description, "collection description", 4000);
    if (patch.provider !== undefined) patch.provider = optionalText(patch.provider, "collection provider", 60);
    if (patch.externalRef !== undefined) patch.externalRef = optionalText(patch.externalRef, "collection external reference", 300);
    if (patch.monitorMode !== undefined) this.#validateMonitorMode(patch.monitorMode);
    return this.db.transaction().execute(async (trx) => {
      const row = await trx.selectFrom("media_collections").selectAll().where("identity_id", "=", identityId).executeTakeFirst();
      if (!row) return null;
      this.#assertExpectedRevision(row, expectedRevision);
      const nextProvider = patch.provider !== undefined ? patch.provider : row.provider;
      const nextExternalRef = patch.externalRef !== undefined ? patch.externalRef : row.external_ref;
      validateProviderReference(nextProvider, nextExternalRef);
      const members = await this.#members(trx, identityId);
      const now = nowIso();
      const result = await trx
        .updateTable("media_collections")
        .set({
          ...(patch.title !== undefined ? { title: patch.title, sort_title: patch.title.toLowerCase() } : {}),
          ...(patch.description !== undefined ? { description: patch.description } : {}),
          ...(patch.provider !== undefined ? { provider: patch.provider } : {}),
          ...(patch.externalRef !== undefined ? { external_ref: patch.externalRef } : {}),
          ...(patch.monitored !== undefined ? { monitored: patch.monitored ? 1 : 0 } : {}),
          ...(patch.monitorMode !== undefined ? { monitor_mode: patch.monitorMode } : {}),
          ...(patch.policy !== undefined ? { policy: JSON.stringify(patch.policy) } : {}),
          updated_at: now,
          revision: sql<number>`revision + 1`,
        })
        .where("identity_id", "=", identityId)
        .where("revision", "=", row.revision)
        .executeTakeFirst();
      this.#assertCompareAndSwap(result.numUpdatedRows);
      await this.#recordChange(trx, row, members, "update", createdBy);
      if (patch.provider !== undefined || patch.externalRef !== undefined) {
        await trx
          .deleteFrom("external_aliases")
          .where("identity_id", "=", identityId)
          .where("namespace", "=", "collection")
          .execute();
        if (nextProvider && nextExternalRef) {
          await new IdentityRepository(trx).setExternalAlias(identityId, {
            provider: nextProvider,
            namespace: "collection",
            value: nextExternalRef,
          });
        }
      }
      return this.#getWith(trx, identityId, true);
    });
  }

  async replaceMembers(
    identityId: string,
    members: readonly MediaCollectionMemberInput[],
    options: {
      createdBy?: string | null;
      operation?: MediaCollectionChangeOperation;
      expectedRevision?: number;
    } = {}
  ): Promise<MediaCollection | null> {
    return this.db.transaction().execute((trx) =>
      new MediaCollectionRepository(trx).replaceMembersInCurrentTransaction(
        identityId,
        members,
        options
      )
    );
  }

  /**
   * Replace members while the caller owns the transaction. Provider refresh uses this alongside
   * identity/alias creation so an abort cannot leave a half-materialized collection graph.
   */
  async replaceMembersInCurrentTransaction(
    identityId: string,
    members: readonly MediaCollectionMemberInput[],
    options: {
      createdBy?: string | null;
      operation?: MediaCollectionChangeOperation;
      expectedRevision?: number;
    } = {}
  ): Promise<MediaCollection | null> {
    const row = await this.db
      .selectFrom("media_collections")
      .selectAll()
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    if (!row) return null;
    this.#assertExpectedRevision(row, options.expectedRevision);
    const normalized = normalizeMembers(row.domain, members);
    await assertMemberIdentities(this.db, row.domain, normalized);
    const before = await this.#members(this.db, identityId);
    const now = nowIso();
    const result = await this.db
      .updateTable("media_collections")
      .set({ updated_at: now, revision: sql<number>`revision + 1` })
      .where("identity_id", "=", identityId)
      .where("revision", "=", row.revision)
      .executeTakeFirst();
    this.#assertCompareAndSwap(result.numUpdatedRows);
    await this.#recordChange(
      this.db,
      row,
      before,
      options.operation ?? "members",
      options.createdBy ?? null
    );
    await this.#replaceMembers(this.db, identityId, normalized, now);
    return this.#getWith(this.db, identityId, true);
  }

  async recordRefresh(
    identityId: string,
    error: string | null,
    expectedRevision?: number
  ): Promise<boolean> {
    const row = await this.db
      .selectFrom("media_collections")
      .selectAll()
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    if (!row) return false;
    this.#assertExpectedRevision(row, expectedRevision);
    const now = nowIso();
    const result = await this.db
      .updateTable("media_collections")
      .set({
        last_refresh_at: now,
        last_refresh_error: error,
        updated_at: now,
        revision: sql<number>`revision + 1`,
      })
      .where("identity_id", "=", identityId)
      .where("revision", "=", row.revision)
      .executeTakeFirst();
    this.#assertCompareAndSwap(result.numUpdatedRows);
    return true;
  }

  async softDelete(
    identityId: string,
    deletedBy: string | null = null,
    expectedRevision?: number
  ): Promise<boolean> {
    return this.#setDeleted(identityId, true, deletedBy, expectedRevision);
  }

  async restore(
    identityId: string,
    restoredBy: string | null = null,
    expectedRevision?: number
  ): Promise<boolean> {
    return this.#setDeleted(identityId, false, restoredBy, expectedRevision);
  }

  async undoLast(
    identityId: string,
    undoneBy: string | null = null,
    expectedRevision?: number
  ): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      const change = await trx
        .selectFrom("media_collection_changes")
        .selectAll()
        .where("collection_identity_id", "=", identityId)
        .where("undone_at", "is", null)
        .orderBy("created_at", "desc")
        .orderBy("id", "desc")
        .executeTakeFirst();
      if (!change) return false;
      const current = await trx.selectFrom("media_collections").selectAll().where("identity_id", "=", identityId).executeTakeFirst();
      if (!current) return false;
      this.#assertExpectedRevision(current, expectedRevision);
      const before = JSON.parse(change.before_collection) as CollectionConfigSnapshot;
      const members = JSON.parse(change.before_members) as MemberSnapshot[];
      const result = await trx
        .updateTable("media_collections")
        .set({
          domain: before.domain,
          title: before.title,
          sort_title: before.sortTitle.toLowerCase(), // D11: old snapshots may be mixed case
          description: before.description,
          provider: before.provider,
          external_ref: before.externalRef,
          monitored: before.monitored,
          monitor_mode: before.monitorMode,
          policy: before.policy,
          deleted_at: before.deletedAt,
          deleted_by: before.deletedBy,
          last_refresh_at: before.lastRefreshAt,
          last_refresh_error: before.lastRefreshError,
          updated_at: nowIso(),
          revision: sql<number>`revision + 1`,
        })
        .where("identity_id", "=", identityId)
        .where("revision", "=", current.revision)
        .executeTakeFirst();
      this.#assertCompareAndSwap(result.numUpdatedRows);
      // `update()` synchronizes the canonical collection alias when provider/reference changes.
      // Undo must restore that same invariant in the very transaction that restores the snapshot;
      // otherwise provider lookup can keep resolving the abandoned reference.
      await trx
        .deleteFrom("external_aliases")
        .where("identity_id", "=", identityId)
        .where("namespace", "=", "collection")
        .execute();
      if (before.provider && before.externalRef) {
        await new IdentityRepository(trx).setExternalAlias(identityId, {
          provider: before.provider,
          namespace: "collection",
          value: before.externalRef,
        });
      }
      await this.#replaceMembers(trx, identityId, members, nowIso());
      await trx
        .updateTable("media_collection_changes")
        .set({ undone_at: nowIso(), undone_by: undoneBy })
        .where("id", "=", change.id)
        .execute();
      return true;
    });
  }

  async history(identityId: string, limit = 50): Promise<MediaCollectionChange[]> {
    const rows = await this.db
      .selectFrom("media_collection_changes")
      .selectAll()
      .where("collection_identity_id", "=", identityId)
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(Math.max(1, Math.min(200, limit)))
      .execute();
    return rows.map((row) => ({
      id: row.id,
      operation: row.operation,
      createdAt: row.created_at,
      createdBy: row.created_by,
      undoneAt: row.undone_at,
      undoneBy: row.undone_by,
    }));
  }

  async #setDeleted(
    identityId: string,
    deleted: boolean,
    actor: string | null,
    expectedRevision?: number
  ): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      const row = await trx.selectFrom("media_collections").selectAll().where("identity_id", "=", identityId).executeTakeFirst();
      if (!row || (deleted ? row.deleted_at !== null : row.deleted_at === null)) return false;
      this.#assertExpectedRevision(row, expectedRevision);
      const members = await this.#members(trx, identityId);
      const now = nowIso();
      const result = await trx
        .updateTable("media_collections")
        .set({
          deleted_at: deleted ? now : null,
          deleted_by: deleted ? actor : null,
          updated_at: now,
          revision: sql<number>`revision + 1`,
        })
        .where("identity_id", "=", identityId)
        .where("revision", "=", row.revision)
        .executeTakeFirst();
      this.#assertCompareAndSwap(result.numUpdatedRows);
      await this.#recordChange(trx, row, members, deleted ? "delete" : "restore", actor);
      return true;
    });
  }

  #assertExpectedRevision(row: MediaCollectionsTable, expectedRevision: number | undefined): void {
    if (expectedRevision !== undefined && row.revision !== expectedRevision) {
      throw new MediaCollectionConflictError();
    }
  }

  #assertCompareAndSwap(numUpdatedRows: number | bigint | undefined): void {
    if (Number(numUpdatedRows ?? 0) !== 1) throw new MediaCollectionConflictError();
  }

  async #members(db: Db, identityId: string): Promise<MediaCollectionMembersTable[]> {
    return db
      .selectFrom("media_collection_members")
      .selectAll()
      .where("collection_identity_id", "=", identityId)
      .orderBy("position")
      .execute();
  }

  async #getWith(db: Db, identityId: string, includeDeleted: boolean): Promise<MediaCollection | null> {
    const row = await db
      .selectFrom("media_collections")
      .selectAll()
      .where("identity_id", "=", identityId)
      .$if(!includeDeleted, (query) => query.where("deleted_at", "is", null))
      .executeTakeFirst();
    if (!row) return null;
    return toCollection(row, await this.#members(db, identityId));
  }

  async #replaceMembers(db: Db, identityId: string, members: readonly MemberSnapshot[], timestamp: string): Promise<void> {
    await db.deleteFrom("media_collection_members").where("collection_identity_id", "=", identityId).execute();
    if (members.length === 0) return;
    await db
      .insertInto("media_collection_members")
      .values(
        members.map((member) => ({
          id: randomUUID(),
          collection_identity_id: identityId,
          position: member.position,
          resource_ref: member.resourceRef,
          member_identity_id: member.memberIdentityId,
          title: member.title,
          year: member.year,
          created_at: timestamp,
          updated_at: timestamp,
        }))
      )
      .execute();
  }

  async #recordChange(
    db: Db,
    row: MediaCollectionsTable,
    members: readonly MediaCollectionMembersTable[],
    operation: MediaCollectionChangeOperation,
    createdBy: string | null
  ): Promise<void> {
    const change: MediaCollectionChangesTable = {
      id: randomUUID(),
      collection_identity_id: row.identity_id,
      operation,
      before_collection: JSON.stringify(configSnapshot(row)),
      before_members: JSON.stringify(members.map(memberSnapshot)),
      created_at: nowIso(),
      created_by: createdBy,
      undone_at: null,
      undone_by: null,
    };
    await db.insertInto("media_collection_changes").values(change).execute();
  }

  #validateDomain(domain: MediaCollectionDomain): void {
    if (!MEDIA_COLLECTION_DOMAINS.includes(domain)) throw new Error(`unsupported collection domain "${domain}"`);
  }

  #validateMonitorMode(mode: MediaCollectionMonitorMode): void {
    if (!MEDIA_COLLECTION_MONITOR_MODES.includes(mode)) throw new Error(`unsupported collection monitor mode "${mode}"`);
  }
}
