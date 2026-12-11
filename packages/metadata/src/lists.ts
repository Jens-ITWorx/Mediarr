import { randomUUID } from "node:crypto";
import type { Db, ListSourcesTable } from "@mediarr/database";
import { lockQualityProfileReferences, nowIso, sql } from "@mediarr/database";

/**
 * Identity-aware list/watchlist sync (SECOND_PASS_AUDIT P1 §17). Snapshots are durable; a
 * remote list dropping an item marks it absent — REMOVAL NEVER DELETES MEDIA. There is no
 * delete policy option by design.
 */

export interface RemoteListItem {
  /** stable provider id when available, else a normalized title key */
  externalKey: string;
  title: string;
  year?: number;
}

export interface ListSourceAdapter {
  readonly kind: string;
  fetchItems(source: ListSourcesTable): Promise<RemoteListItem[]>;
}

export interface ListSyncResult {
  sourceId: string;
  added: RemoteListItem[];
  stillPresent: number;
  newlyAbsent: string[];
  returned: string[];
  /** items the caller should materialize into the library per source policy */
  toAdd: { item: RemoteListItem; policy: Record<string, unknown> }[];
}

export class ListSyncEngine {
  readonly #adapters = new Map<string, ListSourceAdapter>();

  constructor(private readonly db: Db) {}

  register(adapter: ListSourceAdapter): void {
    if (this.#adapters.has(adapter.kind))
      throw new Error(`List adapter "${adapter.kind}" already registered`);
    this.#adapters.set(adapter.kind, adapter);
  }

  /** Fetch current remote contents for a preview without changing any snapshot or library row. */
  async fetchPreviewItems(source: ListSourcesTable): Promise<RemoteListItem[]> {
    const adapter = this.#adapters.get(source.kind);
    if (!adapter) throw new Error(`No list adapter for kind "${source.kind}"`);
    return adapter.fetchItems(source);
  }

  async createSource(input: {
    name: string;
    kind: string;
    domain: string;
    url?: string;
    settings?: Record<string, unknown>;
    policy?: Record<string, unknown>;
    /** how often to poll; six hours is a courteous default for a third-party list */
    intervalMinutes?: number;
    targetRoot?: string | null;
    qualityProfileId?: string | null;
    /** all | future-only | none */
    monitorMode?: string;
    filters?: Record<string, unknown>;
    tags?: string[];
    enabled?: boolean;
  }): Promise<string> {
    if (!this.db.isTransaction)
      return this.db.transaction().execute((trx) => new ListSyncEngine(trx).createSource(input));
    await lockQualityProfileReferences(this.db, [input.qualityProfileId]);
    const id = randomUUID();
    const now = nowIso();
    await this.db
      .insertInto("list_sources")
      .values({
        id,
        name: input.name,
        kind: input.kind,
        domain: input.domain,
        url: input.url ?? null,
        settings: JSON.stringify(input.settings ?? {}),
        enabled: input.enabled === false ? 0 : 1,
        policy: JSON.stringify(input.policy ?? { addMonitored: true }),
        created_at: now,
        updated_at: now,
        interval_minutes: input.intervalMinutes ?? 360,
        last_run_at: null,
        // a new list is due immediately; nothing is added until it actually runs
        next_run_at: now,
        last_error: null,
        health: "unknown",
        items_last_run: 0,
        target_root: input.targetRoot ?? null,
        quality_profile_id: input.qualityProfileId ?? null,
        monitor_mode: input.monitorMode ?? "all",
        filters: JSON.stringify(input.filters ?? {}),
        tags: JSON.stringify(input.tags ?? []),
      })
      .execute();
    return id;
  }

  /** Record the outcome of a run so health, last/next run and the error are visible in the UI. */
  async recordRun(
    sourceId: string,
    outcome: { items: number; error?: string | null }
  ): Promise<void> {
    const source = await this.db
      .selectFrom("list_sources")
      .select(["interval_minutes"])
      .where("id", "=", sourceId)
      .executeTakeFirst();
    const interval = Number(source?.interval_minutes ?? 360);
    const now = Date.now();
    await this.db
      .updateTable("list_sources")
      .set({
        last_run_at: new Date(now).toISOString(),
        next_run_at: new Date(now + interval * 60_000).toISOString(),
        last_error: outcome.error ?? null,
        health: outcome.error ? "failing" : "healthy",
        items_last_run: outcome.items,
        updated_at: new Date(now).toISOString(),
      })
      .where("id", "=", sourceId)
      .execute();
  }

  /** Sources whose polling interval has elapsed. Disabled sources are never due. */
  async dueSources(now = new Date()): Promise<string[]> {
    const rows = await this.db
      .selectFrom("list_sources")
      .select(["id"])
      .where("enabled", "=", 1)
      .where((eb) =>
        eb.or([eb("next_run_at", "is", null), eb("next_run_at", "<=", now.toISOString())])
      )
      .execute();
    return rows.map((r) => r.id);
  }

  /** Idempotent snapshot sync: re-running with identical remote content changes nothing. */
  async sync(sourceId: string, options: { signal?: AbortSignal } = {}): Promise<ListSyncResult> {
    options.signal?.throwIfAborted();
    const source = await this.db
      .selectFrom("list_sources")
      .selectAll()
      .where("id", "=", sourceId)
      .executeTakeFirstOrThrow();
    const adapter = this.#adapters.get(source.kind);
    if (!adapter) throw new Error(`No list adapter for kind "${source.kind}"`);

    const remote = await adapter.fetchItems(source);
    options.signal?.throwIfAborted();
    const unique = new Map<string, RemoteListItem>();
    for (const item of remote) {
      const previous = unique.get(item.externalKey);
      if (previous && (previous.title !== item.title || previous.year !== item.year))
        throw new Error(`List returned conflicting items for key "${item.externalKey}"`);
      unique.set(item.externalKey, item);
    }
    return this.db.transaction().execute(async (trx) => {
      // Acquire the same source row lock used by materialization before reading or replacing a
      // snapshot. Remote I/O remains outside the transaction; readers never see a partial snapshot.
      await trx
        .updateTable("list_sources")
        .set({ name: sql.ref("name") })
        .where("id", "=", sourceId)
        .execute();
      const current = await trx
        .selectFrom("list_sources")
        .selectAll()
        .where("id", "=", sourceId)
        .executeTakeFirstOrThrow();
      if (
        current.kind !== source.kind ||
        current.url !== source.url ||
        current.settings !== source.settings
      )
        throw new Error("List configuration changed during refresh; retry with the current source");
      options.signal?.throwIfAborted();
      const now = nowIso();
      const existing = await trx
        .selectFrom("list_items")
        .selectAll()
        .where("source_id", "=", sourceId)
        .execute();
      const existingByKey = new Map(existing.map((i) => [i.external_key, i]));
      const remoteKeys = new Set(remote.map((r) => r.externalKey));

      const result: ListSyncResult = {
        sourceId,
        added: [],
        stillPresent: 0,
        newlyAbsent: [],
        returned: [],
        toAdd: [],
      };
      const policy = JSON.parse(current.policy) as Record<string, unknown>;

      for (const item of unique.values()) {
        options.signal?.throwIfAborted();
        const known = existingByKey.get(item.externalKey);
        if (!known) {
          await trx
            .insertInto("list_items")
            .values({
              id: randomUUID(),
              source_id: sourceId,
              external_key: item.externalKey,
              title: item.title,
              year: item.year ?? null,
              resolved_identity_id: null,
              first_seen_at: now,
              last_seen_at: now,
              absent_since: null,
            })
            .execute();
          result.added.push(item);
          result.toAdd.push({ item, policy });
        } else {
          const updates = {
            last_seen_at: now,
            title: item.title,
            year: item.year ?? null,
            absent_since: null,
          };
          if (known.absent_since) {
            result.returned.push(item.externalKey);
          } else {
            result.stillPresent++;
          }
          await trx
            .updateTable("list_items")
            // ST063: a title that returns starts clean; its next removal is handled again
            .set(known.absent_since ? { ...updates, removal_outcome: null, removal_applied_at: null } : updates)
            .where("id", "=", known.id)
            .execute();
        }
      }

      for (const item of existing) {
        if (!remoteKeys.has(item.external_key) && !item.absent_since) {
          // NON-DESTRUCTIVE by construction: only the snapshot marker changes.
          await trx
            .updateTable("list_items")
            .set({ absent_since: now })
            .where("id", "=", item.id)
            .execute();
          result.newlyAbsent.push(item.external_key);
        }
      }
      options.signal?.throwIfAborted();
      return result;
    });
  }

  /** Links a snapshot item to the library identity created/matched for it. */
  async resolveItem(sourceId: string, externalKey: string, identityId: string): Promise<void> {
    await this.db
      .updateTable("list_items")
      .set({ resolved_identity_id: identityId })
      .where("source_id", "=", sourceId)
      .where("external_key", "=", externalKey)
      .execute();
  }
}
