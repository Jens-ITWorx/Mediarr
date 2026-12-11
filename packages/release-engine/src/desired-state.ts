import { createHash, randomUUID } from "node:crypto";
import type { Db, ManagedItemMode } from "@mediarr/database";
import { nowIso, sql } from "@mediarr/database";
import {
  lockCustomFormats,
  recordCustomFormatRevision,
  validateDesiredFormats,
  type DesiredCustomFormat,
} from "./configstudio.js";

/**
 * Desired-state, drift and rollback for managed policy (§26–§33).
 *
 * A guide-driven custom-format set is a *shared* artefact: upstream keeps editing it, and so does
 * the operator. The failure mode this exists to prevent is the quiet one — a resync silently
 * reverting a deliberate local change, or an upstream edit silently changing what a live library
 * accepts. So three things are always separable and always visible:
 *
 *   DESIRED  — what the pinned source revision says the item should be
 *   CURRENT  — what is actually in the live table right now
 *   DRIFT    — the difference, with the reason it exists (upstream moved / someone edited locally)
 *
 * Pinning is what makes DESIRED meaningful: a sync applies the revision the operator chose, so an
 * upstream change is something you *adopt*, never something that happens to you.
 */

export type ItemStatus =
  /** live content matches the pinned desired content */
  | "IN_SYNC"
  /** the live item was changed after it was applied — someone edited it here */
  | "DRIFTED"
  /** the source has newer content for this item than what was applied */
  | "OUTDATED"
  /** the source no longer ships it; the local item is kept until a human decides */
  | "DEPRECATED"
  /** the operator deliberately owns this one; sync reports but does not touch it */
  | "OVERRIDDEN"
  /** the source ships it and it is missing locally */
  | "MISSING"
  /** exists locally, no source claims it */
  | "UNMANAGED";

export interface ItemState {
  name: string;
  externalId: string | null;
  sourceId: string | null;
  sourceName: string | null;
  status: ItemStatus;
  mode: ManagedItemMode | null;
  /** why the status is what it is — a status without evidence cannot be acted on */
  detail: string;
  /** which fields differ, when something differs */
  fields: string[];
  revision: string | null;
}

export interface SyncPreviewEntry {
  name: string;
  externalId: string | null;
  action: "add" | "update" | "adopt" | "skip-override" | "skip-ignored" | "deprecate" | "unchanged";
  reason: string;
  fields?: string[];
}

export interface SyncPreview {
  sourceId: string;
  sourceName: string;
  fromRevision: string | null;
  toRevision: string | null;
  /** SHA-256 of the exact canonical definition set used to compute this preview. */
  contentHash: string;
  entries: SyncPreviewEntry[];
  /** counts, so the UI leads with the shape of the change rather than a wall of rows */
  summary: Record<SyncPreviewEntry["action"], number>;
}

/**
 * A definition document may assert the revision it was fetched from, but it may never move the
 * source pin implicitly. The API maps this typed conflict to HTTP 409 while callers inside the
 * product remain protected by the same invariant.
 */
export class DesiredStateRevisionConflictError extends Error {
  override readonly name = "DesiredStateRevisionConflictError";

  constructor(
    readonly sourceId: string,
    readonly pinnedRevision: string | null,
    readonly requestedRevision: string
  ) {
    super(
      `policy source ${sourceId} is pinned to ${pinnedRevision ?? "no revision"}; ` +
        `requested revision ${requestedRevision} must be pinned first`
    );
  }
}

/**
 * The identity fields in one definition document must be unambiguous before a sync writes
 * anything. In particular, silently collapsing duplicate names through a Map would make the
 * preview disagree with the item that is eventually applied.
 */
export class DesiredStateDuplicateIdentityError extends Error {
  override readonly name = "DesiredStateDuplicateIdentityError";

  constructor(
    readonly field: "name" | "trashId",
    readonly value: string
  ) {
    super(`desired-state definitions contain duplicate ${field} identity ${JSON.stringify(value)}`);
  }
}

/** The source pin changed after the sync read it, so the whole sync is rolled back. */
export class DesiredStatePinChangedError extends Error {
  override readonly name = "DesiredStatePinChangedError";

  constructor(
    readonly sourceId: string,
    readonly expectedRevision: string | null
  ) {
    super(
      `policy source ${sourceId} pin changed while syncing revision ${expectedRevision ?? "null"}`
    );
  }
}

type DesiredStateStore = Pick<Db, "selectFrom" | "insertInto" | "updateTable">;

function assertUniqueIncomingIdentities(incoming: DesiredCustomFormat[]): void {
  const names = new Set<string>();
  const externalIds = new Set<string>();
  for (const item of incoming) {
    if (names.has(item.name)) throw new DesiredStateDuplicateIdentityError("name", item.name);
    names.add(item.name);

    const externalId = item.trashId ?? null;
    if (externalId === null) continue;
    if (externalIds.has(externalId)) {
      throw new DesiredStateDuplicateIdentityError("trashId", externalId);
    }
    externalIds.add(externalId);
  }
}

export function hashDesired(item: DesiredCustomFormat): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        spec: canonical(item.spec),
        mediaDomains: canonical(item.mediaDomains ?? null),
        trashId: item.trashId ?? null,
      })
    )
    .digest("hex");
}

/**
 * Stable identity for a complete imported definition document. Ordering from a paste/fetch is not
 * semantic, so formats are sorted by their durable upstream identity before hashing. This lets the
 * management UI prove which exact content was previewed without persisting the operator's document.
 */
export function hashDesiredSet(incoming: DesiredCustomFormat[], revision: string | null): string {
  const formats = incoming
    .map((item) => ({
      name: item.name,
      externalId: item.trashId ?? null,
      contentHash: hashDesired(item),
    }))
    .sort(
      (left, right) =>
        (left.externalId ?? "").localeCompare(right.externalId ?? "") ||
        left.name.localeCompare(right.name) ||
        left.contentHash.localeCompare(right.contentHash)
    );
  return createHash("sha256").update(JSON.stringify({ revision, formats })).digest("hex");
}

/** Stable ordering so two structurally identical documents hash identically. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)])
    );
  }
  return value;
}

export class DesiredStateManager {
  constructor(
    private readonly db: Db,
    private readonly kind = "custom-formats"
  ) {}

  async listSources() {
    return this.db
      .selectFrom("policy_sources")
      .selectAll()
      .where("kind", "=", this.kind)
      .orderBy("name")
      .execute();
  }

  async createSource(input: {
    name: string;
    url?: string | null;
    pinnedRevision?: string | null;
    autoAdopt?: boolean;
  }): Promise<string> {
    const id = randomUUID();
    await this.db
      .insertInto("policy_sources")
      .values({
        id,
        kind: this.kind,
        name: input.name,
        url: input.url ?? null,
        pinned_revision: input.pinnedRevision ?? null,
        last_synced_revision: null,
        last_synced_at: null,
        last_error: null,
        enabled: 1,
        auto_adopt: input.autoAdopt ? 1 : 0,
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    return id;
  }

  /**
   * Move the pin. This is the ONLY way a newer upstream revision becomes desired, and it does not
   * apply anything by itself — the operator still previews and syncs, so the diff is seen first.
   */
  async pin(sourceId: string, revision: string | null): Promise<void> {
    await this.db
      .updateTable("policy_sources")
      .set({ pinned_revision: revision, updated_at: nowIso() })
      .where("id", "=", sourceId)
      .execute();
  }

  /**
   * The full picture: every live custom format and every managed item, classified.
   *
   * DRIFT is detected by comparing the live content's hash to the hash recorded when the item was
   * applied. That distinguishes the two cases an operator confuses at their peril: "someone changed
   * this here" (DRIFTED) versus "the source has something newer" (OUTDATED).
   */
  async computeState(): Promise<ItemState[]> {
    const [live, managed, sources] = await Promise.all([
      this.db.selectFrom("custom_formats").selectAll().execute(),
      this.db.selectFrom("managed_items").selectAll().where("kind", "=", this.kind).execute(),
      this.listSources(),
    ]);
    const sourceName = new Map(sources.map((s) => [s.id, s.name]));
    const managedByName = new Map(managed.map((m) => [m.name, m]));
    const out: ItemState[] = [];

    for (const format of live) {
      const record = managedByName.get(format.name);
      const currentHash = hashDesired({
        name: format.name,
        spec: JSON.parse(format.spec) as DesiredCustomFormat["spec"],
        mediaDomains: format.media_domains ? (JSON.parse(format.media_domains) as string[]) : null,
        trashId: format.trash_id ?? null,
      });

      if (!record) {
        out.push({
          name: format.name,
          externalId: format.trash_id ?? null,
          sourceId: null,
          sourceName: null,
          status: "UNMANAGED",
          mode: null,
          detail: "Local format; no source claims it. It is never touched by a sync.",
          fields: [],
          revision: null,
        });
        continue;
      }

      const base = {
        name: format.name,
        externalId: record.external_id,
        sourceId: record.source_id,
        sourceName: sourceName.get(record.source_id) ?? null,
        mode: record.mode,
        revision: record.revision,
      };

      if (record.mode === "override") {
        out.push({
          ...base,
          status: "OVERRIDDEN",
          detail: record.override_reason
            ? `Locally owned: ${record.override_reason}`
            : "Locally owned; a sync reports differences but does not change it.",
          fields: currentHash === record.desired_hash ? [] : ["spec"],
        });
        continue;
      }
      if (record.deprecated_at) {
        out.push({
          ...base,
          status: "DEPRECATED",
          detail: `The source stopped shipping this on ${record.deprecated_at.slice(0, 10)}. It is kept until you decide, because something may still reference it.`,
          fields: [],
        });
        continue;
      }
      if (currentHash !== record.desired_hash) {
        out.push({
          ...base,
          status: "DRIFTED",
          detail:
            "The live format no longer matches what was applied from the source — it was edited here.",
          fields: ["spec"],
        });
        continue;
      }
      out.push({
        ...base,
        status: "IN_SYNC",
        detail: "Matches the applied source revision.",
        fields: [],
      });
    }

    // A managed item with no live format: something removed it locally.
    const liveNames = new Set(live.map((f) => f.name));
    for (const record of managed) {
      if (liveNames.has(record.name)) continue;
      out.push({
        name: record.name,
        externalId: record.external_id,
        sourceId: record.source_id,
        sourceName: sourceName.get(record.source_id) ?? null,
        status: record.mode === "ignored" ? "OVERRIDDEN" : "MISSING",
        mode: record.mode,
        detail:
          record.mode === "ignored"
            ? "Deliberately not installed; a sync will not re-add it."
            : "The source ships this but it is not present locally — it was deleted here.",
        fields: [],
        revision: record.revision,
      });
    }

    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * What a sync WOULD do. Nothing is written; this is the screen an operator reads before agreeing.
   * Overrides and ignores are listed as skipped rather than omitted — silence about a difference is
   * how a resync surprises somebody.
   */
  async previewSync(
    sourceId: string,
    incoming: DesiredCustomFormat[],
    revision: string | null
  ): Promise<SyncPreview> {
    assertUniqueIncomingIdentities(incoming);
    return this.#previewSync(this.db, sourceId, incoming, revision);
  }

  async #previewSync(
    db: DesiredStateStore,
    sourceId: string,
    incoming: DesiredCustomFormat[],
    revision: string | null
  ): Promise<SyncPreview> {
    const source = await db
      .selectFrom("policy_sources")
      .selectAll()
      .where("id", "=", sourceId)
      .executeTakeFirst();
    if (!source) throw new Error(`policy source ${sourceId} not found`);

    // The document revision is an assertion, never an alternate revision-control path. Explicit
    // null/omission means "use the stored pin"; a non-null mismatch must fail closed so a direct API
    // caller cannot bypass PUT /policy/sources/:id/pin.
    if (revision !== null && revision !== source.pinned_revision) {
      throw new DesiredStateRevisionConflictError(sourceId, source.pinned_revision, revision);
    }
    const effectiveRevision = source.pinned_revision;

    const [live, managed] = await Promise.all([
      db.selectFrom("custom_formats").selectAll().execute(),
      db
        .selectFrom("managed_items")
        .selectAll()
        .where("kind", "=", this.kind)
        .where("source_id", "=", sourceId)
        .execute(),
    ]);
    const liveByName = new Map(live.map((f) => [f.name, f]));
    const managedByName = new Map(managed.map((m) => [m.name, m]));
    const incomingNames = new Set(incoming.map((i) => i.name));

    const entries: SyncPreviewEntry[] = [];

    for (const want of incoming) {
      const record = managedByName.get(want.name);
      const existing = liveByName.get(want.name);
      const wantHash = hashDesired(want);

      if (record?.mode === "ignored") {
        entries.push({
          name: want.name,
          externalId: want.trashId ?? null,
          action: "skip-ignored",
          reason: "You chose not to install this item.",
        });
        continue;
      }
      if (record?.mode === "override") {
        entries.push({
          name: want.name,
          externalId: want.trashId ?? null,
          action: "skip-override",
          reason:
            record.override_reason ??
            "Locally owned — the source has a different version, and it is left alone.",
        });
        continue;
      }
      if (!existing) {
        entries.push({
          name: want.name,
          externalId: want.trashId ?? null,
          action: "add",
          reason: "Shipped by the source and not present locally.",
        });
        continue;
      }
      if (!record) {
        // §29 — a local item with the same identity. Adoption is offered, not assumed: taking
        // ownership of somebody's own work without asking is how a sync destroys trust.
        entries.push({
          name: want.name,
          externalId: want.trashId ?? null,
          action: source.auto_adopt === 1 ? "adopt" : "skip-override",
          reason:
            source.auto_adopt === 1
              ? "An existing local format with the same name is adopted by this source."
              : "A local format with this name already exists. Enable adoption on the source, or rename one of them.",
        });
        continue;
      }
      const currentHash = hashDesired({
        name: existing.name,
        spec: JSON.parse(existing.spec) as DesiredCustomFormat["spec"],
        mediaDomains: existing.media_domains
          ? (JSON.parse(existing.media_domains) as string[])
          : null,
        trashId: existing.trash_id ?? null,
      });
      if (currentHash === wantHash) {
        entries.push({
          name: want.name,
          externalId: want.trashId ?? null,
          action: "unchanged",
          reason: "Already matches the source.",
        });
        continue;
      }
      entries.push({
        name: want.name,
        externalId: want.trashId ?? null,
        action: "update",
        reason:
          currentHash === record.desired_hash
            ? "The source has a newer version of this item."
            : "The source has a newer version AND this item was edited locally — applying will discard the local edit.",
        fields: ["spec"],
      });
    }

    // §30 — items the source dropped. They are never deleted automatically: something in a profile
    // may still score on them, and a silent removal changes what a library accepts.
    for (const record of managed) {
      if (incomingNames.has(record.name)) continue;
      if (record.deprecated_at) continue;
      entries.push({
        name: record.name,
        externalId: record.external_id,
        action: "deprecate",
        reason:
          "The source no longer ships this. It is marked deprecated and kept — removing it would change what your profiles accept.",
      });
    }

    const summary = entries.reduce<Record<SyncPreviewEntry["action"], number>>(
      (acc, e) => ({ ...acc, [e.action]: (acc[e.action] ?? 0) + 1 }),
      {
        add: 0,
        update: 0,
        adopt: 0,
        "skip-override": 0,
        "skip-ignored": 0,
        deprecate: 0,
        unchanged: 0,
      }
    );

    return {
      sourceId,
      sourceName: source.name,
      fromRevision: source.last_synced_revision,
      toRevision: effectiveRevision,
      contentHash: hashDesiredSet(incoming, effectiveRevision),
      entries,
      summary,
    };
  }

  /**
   * Apply a previewed sync. The preview is recomputed here rather than trusted from the client: a
   * plan the caller supplies is a plan the caller could have edited.
   */
  async applySync(
    sourceId: string,
    incoming: DesiredCustomFormat[],
    revision: string | null
  ): Promise<SyncPreview> {
    assertUniqueIncomingIdentities(incoming);
    validateDesiredFormats(incoming);
    return this.db.transaction().execute(async (trx) => {
      await lockCustomFormats(trx);
      // Serialize complete sync documents per source before reading any live/managed state. A
      // pin-only CAS at the end is insufficient: two different documents can legitimately carry
      // the same pin, preview the same old state, and otherwise commit a non-serializable union.
      // A portable no-op UPDATE acquires the source write/row lock on both SQLite and PostgreSQL
      // without changing operator-visible timestamps or revision state.
      const sourceLock = await trx
        .updateTable("policy_sources")
        .set({ pinned_revision: sql.ref("pinned_revision") })
        .where("id", "=", sourceId)
        .executeTakeFirst();
      if (Number(sourceLock.numUpdatedRows) !== 1) {
        throw new Error(`policy source ${sourceId} not found`);
      }

      const preview = await this.#previewSync(trx, sourceId, incoming, revision);
      const now = nowIso();
      const byName = new Map(incoming.map((i) => [i.name, i]));

      for (const entry of preview.entries) {
        const want = byName.get(entry.name);
        if (entry.action === "deprecate") {
          await trx
            .updateTable("managed_items")
            .set({ deprecated_at: now, updated_at: now })
            .where("source_id", "=", sourceId)
            .where("kind", "=", this.kind)
            .where("name", "=", entry.name)
            .execute();
          continue;
        }
        if (!want || entry.action === "skip-override" || entry.action === "skip-ignored") continue;

        if (entry.action === "add") {
          await trx
            .insertInto("custom_formats")
            .values({
              id: randomUUID(),
              name: want.name,
              spec: JSON.stringify(want.spec),
              media_domains: want.mediaDomains ? JSON.stringify(want.mediaDomains) : null,
              trash_id: want.trashId ?? null,
              created_at: now,
              updated_at: now,
            })
            .execute();
        } else if (entry.action === "update") {
          await trx
            .updateTable("custom_formats")
            .set({
              spec: JSON.stringify(want.spec),
              media_domains: want.mediaDomains ? JSON.stringify(want.mediaDomains) : null,
              trash_id: want.trashId ?? null,
              updated_at: now,
            })
            .where("name", "=", want.name)
            .execute();
        }

        await this.#recordManaged(
          trx,
          sourceId,
          want,
          preview.toRevision,
          entry.action === "adopt" ? now : null
        );
      }

      const expectedRevision = preview.toRevision;
      const sourceUpdate = await trx
        .updateTable("policy_sources")
        .set({
          last_synced_revision: expectedRevision,
          last_synced_at: now,
          last_error: null,
          updated_at: now,
        })
        .where("id", "=", sourceId)
        .where((eb) =>
          expectedRevision === null
            ? eb("pinned_revision", "is", null)
            : eb("pinned_revision", "=", expectedRevision)
        )
        .executeTakeFirst();
      if (Number(sourceUpdate.numUpdatedRows) !== 1) {
        throw new DesiredStatePinChangedError(sourceId, expectedRevision);
      }

      await recordCustomFormatRevision(trx, {
        source: "trash",
        sourceDetail: `${sourceId}@${revision ?? "unversioned"}`,
      });
      return preview;
    });
  }

  async #recordManaged(
    db: DesiredStateStore,
    sourceId: string,
    want: DesiredCustomFormat,
    revision: string | null,
    adoptedAt: string | null
  ): Promise<void> {
    const now = nowIso();
    const existing = await db
      .selectFrom("managed_items")
      .select(["id"])
      .where("source_id", "=", sourceId)
      .where("kind", "=", this.kind)
      .where("name", "=", want.name)
      .executeTakeFirst();
    const values = {
      external_id: want.trashId ?? null,
      desired_hash: hashDesired(want),
      revision,
      deprecated_at: null,
      updated_at: now,
    };
    if (existing) {
      await db.updateTable("managed_items").set(values).where("id", "=", existing.id).execute();
      return;
    }
    await db
      .insertInto("managed_items")
      .values({
        id: randomUUID(),
        source_id: sourceId,
        kind: this.kind,
        name: want.name,
        mode: "managed",
        override_reason: null,
        adopted_at: adoptedAt,
        created_at: now,
        ...values,
      })
      .execute();
  }

  /**
   * Record the operator's decision about one item. Marking something OVERRIDE is what makes a local
   * edit permanent — until then a sync would offer to overwrite it, and the preview says so.
   */
  async setMode(
    name: string,
    mode: ManagedItemMode,
    reason?: string | null
  ): Promise<{ updated: boolean }> {
    const result = await this.db
      .updateTable("managed_items")
      .set({ mode, override_reason: reason ?? null, updated_at: nowIso() })
      .where("kind", "=", this.kind)
      .where("name", "=", name)
      .executeTakeFirst();
    return { updated: Number(result.numUpdatedRows) > 0 };
  }

  /**
   * Take the LIVE content of a drifted item as the new desired baseline — "yes, I meant that". It
   * does not change the item; it changes what drift is measured against, which is the honest way to
   * accept a local edit without pretending the source produced it.
   */
  async acceptDrift(name: string): Promise<{ accepted: boolean }> {
    const format = await this.db
      .selectFrom("custom_formats")
      .selectAll()
      .where("name", "=", name)
      .executeTakeFirst();
    if (!format) return { accepted: false };
    const hash = hashDesired({
      name: format.name,
      spec: JSON.parse(format.spec) as DesiredCustomFormat["spec"],
      mediaDomains: format.media_domains ? (JSON.parse(format.media_domains) as string[]) : null,
      trashId: format.trash_id ?? null,
    });
    const result = await this.db
      .updateTable("managed_items")
      .set({ desired_hash: hash, mode: "override", updated_at: nowIso() })
      .where("kind", "=", this.kind)
      .where("name", "=", name)
      .executeTakeFirst();
    return { accepted: Number(result.numUpdatedRows) > 0 };
  }
}
