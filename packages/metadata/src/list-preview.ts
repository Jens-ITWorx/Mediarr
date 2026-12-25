import type { ApiMessageDescriptor, LocalizedApplicationMessage } from "@mediarr/contracts/core";
import { successMessage } from "@mediarr/contracts/success-messages";
import { randomUUID } from "node:crypto";
import type { Db, DeletionReason, ListSourcesTable } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import {
  AcquisitionExclusionRepository,
  type AcquisitionBlockMatcher,
} from "@mediarr/domain";
import type { RemoteListItem } from "./lists.js";

/**
 * Import List preview and re-add protection (§8/§10).
 *
 * Two ideas do the work here.
 *
 * **Preview never mutates.** An operator has to be able to ask "what would enabling this do?" and get
 * a truthful answer without the asking itself adding anything. So evaluation reads canonical state
 * and returns evidence; nothing is written to the library.
 *
 * **A deliberate removal outranks a remote feed.** If Mediarr was told to remove something and the
 * list still contains it, re-adding it on the next sync would quietly overrule the operator — and it
 * would keep doing so, every interval, forever. A tombstone whose reason is deliberate therefore
 * blocks the re-add and says so, rather than the item silently reappearing.
 */

export type ListItemDisposition =
  | "WOULD_ADD"
  | "WOULD_MONITOR"
  | "ALREADY_EXISTS"
  | "EXCLUDED"
  | "TOMBSTONED"
  | "AMBIGUOUS"
  | "POLICY_REJECTED"
  | "UNSUPPORTED";

export interface ListItemEvaluation {
  externalKey: string;
  title: string;
  year: number | null;
  disposition: ListItemDisposition;
  /** why this disposition — never a bare verdict */
  reason: string;
  reasonMessage?: ApiMessageDescriptor | undefined;
  /** what the operator can do about it, when anything */
  remediation: string | null;
  remediationMessage?: ApiMessageDescriptor | undefined;
  /** the canonical entity this resolved to, when it resolved */
  identityId: string | null;
}

export interface ListPreview {
  sourceId: string;
  sourceName: string;
  domain: string;
  /** true when nothing was written — always true for preview, asserted by tests */
  readOnly: true;
  items: ListItemEvaluation[];
  counts: Record<ListItemDisposition, number>;
}

export interface ListFilters {
  minYear?: number | null;
  maxYear?: number | null;
  titleContains?: string | null;
  excludeTitleContains?: string | null;
}

/** Domains a list can currently target — anything else is honestly reported as UNSUPPORTED. */
const SUPPORTED_DOMAINS = new Set(["movie", "series", "book"]);

function emptyCounts(): Record<ListItemDisposition, number> {
  return {
    WOULD_ADD: 0,
    WOULD_MONITOR: 0,
    ALREADY_EXISTS: 0,
    EXCLUDED: 0,
    TOMBSTONED: 0,
    AMBIGUOUS: 0,
    POLICY_REJECTED: 0,
    UNSUPPORTED: 0,
  };
}

function normalizeTitle(title: string): string {
  return title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\b(the|a|an)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function listIdentityResourceRef(domain: string, identityId: string): string {
  if (domain === "movie") return `movie:${identityId}`;
  if (domain === "series") return `series:${identityId}`;
  if (domain === "book") return `book-work:${identityId}`;
  return `${domain}:${identityId}`;
}

const blockMessages = {
  exclusion: { global: "successMessage.preview.block.exclusion.global", domain: "successMessage.preview.block.exclusion.domain", item: "successMessage.preview.block.exclusion.item", representation: "successMessage.preview.block.exclusion.representation" },
  tombstone: { global: "successMessage.preview.block.tombstone.global", domain: "successMessage.preview.block.tombstone.domain", item: "successMessage.preview.block.tombstone.item", representation: "successMessage.preview.block.tombstone.representation" },
} as const;
function blockReason(block: { kind: "exclusion" | "tombstone"; reason: string; scopeType: string }): LocalizedApplicationMessage {
  const keys = blockMessages[block.kind];
  if (!Object.prototype.hasOwnProperty.call(keys, block.scopeType))
    return { message: `${block.kind === "tombstone" ? "Reacquisition blocked by a deletion tombstone" : "Acquisition exclusion active"} (${block.scopeType}): ${block.reason}` };
  return successMessage(keys[block.scopeType as keyof typeof keys], { apiValue0: block.reason });
}

/**
 * Why the folder or quality profile stored on a list cannot be applied, or null. Checked when a
 * list is saved and again on every preview and run, because either can disappear in between.
 */
export async function listRoutingProblem(
  db: Db,
  source: Pick<ListSourcesTable, "domain" | "target_root" | "quality_profile_id">
): Promise<LocalizedApplicationMessage | null> {
  if (source.target_root) {
    // Books have one library folder from the configuration, so there is nothing to choose between.
    if (source.domain !== "movie" && source.domain !== "series")
      return successMessage("successMessage.preview.folderUnsupported");
    const folder = await db
      .selectFrom("root_folders")
      .select("id")
      .where("id", "=", source.target_root)
      .where("domain", "=", source.domain)
      .executeTakeFirst();
    if (!folder) return successMessage("successMessage.preview.folderUnavailable");
  }
  if (source.quality_profile_id) {
    const profile = await db
      .selectFrom("quality_profiles")
      .select("id")
      .where("id", "=", source.quality_profile_id)
      .executeTakeFirst();
    if (!profile) return successMessage("successMessage.preview.profileUnavailable");
  }
  return null;
}

interface ExistingListIdentity {
  identityId: string;
  resourceRef: string;
  normalized: string;
  year: number | null;
  monitored: boolean;
}

/**
 * An indexed view of one source's canonical evidence. Materialization prepares it while holding its
 * transaction lock and records each created/updated identity, so later items see earlier writes
 * without reloading the entire library. A new transaction always prepares a new context.
 */
export class ListPreviewContext {
  readonly #existing = new Map<string, Map<string, ExistingListIdentity>>();
  readonly #identityTitles = new Map<string, string>();
  readonly #excludedTitles = new Map<string, { source_id: string | null; reason: string }>();
  readonly #excludedKeys = new Map<string, { source_id: string | null; reason: string }>();
  readonly #tombstones = new Map<string, { reason: string }>();

  constructor(
    private readonly source: ListSourcesTable,
    exclusions: {
      title: string;
      external_key: string | null;
      source_id: string | null;
      reason: string;
    }[],
    tombstones: { title: string; reason: string }[],
    existing: ExistingListIdentity[],
    private readonly acquisitionBlocks: AcquisitionBlockMatcher | null = null,
    /** set while the list's own folder or profile is unusable: nothing new may be added */
    readonly routingProblem: LocalizedApplicationMessage | null = null
  ) {
    for (const entry of exclusions) {
      this.#excludedTitles.set(normalizeTitle(entry.title), entry);
      if (entry.external_key) this.#excludedKeys.set(entry.external_key, entry);
    }
    for (const entry of tombstones) this.#tombstones.set(normalizeTitle(entry.title), entry);
    for (const entry of existing) this.#record(entry);
  }

  #record(entry: ExistingListIdentity): void {
    const previous = this.#identityTitles.get(entry.identityId);
    if (previous !== undefined && previous !== entry.normalized)
      this.#existing.get(previous)?.delete(entry.identityId);
    let bucket = this.#existing.get(entry.normalized);
    if (!bucket) {
      bucket = new Map();
      this.#existing.set(entry.normalized, bucket);
    }
    bucket.set(entry.identityId, entry);
    this.#identityTitles.set(entry.identityId, entry.normalized);
  }

  /** Call only after the corresponding library write has succeeded in this context's transaction. */
  recordIdentity(identityId: string, item: RemoteListItem, monitored: boolean): void {
    this.#record({
      identityId,
      resourceRef: listIdentityResourceRef(this.source.domain, identityId),
      normalized: normalizeTitle(item.title),
      year: item.year ?? null,
      monitored,
    });
  }

  recordMonitoring(identityId: string, monitored: boolean): void {
    const normalized = this.#identityTitles.get(identityId);
    const existing =
      normalized === undefined ? undefined : this.#existing.get(normalized)?.get(identityId);
    if (existing) this.#record({ ...existing, monitored });
  }

  evaluate(items: RemoteListItem[], filters: ListFilters = {}): ListPreview {
    const source = this.source;
    const evaluations: ListItemEvaluation[] = [];
    for (const item of items) {
      const norm = normalizeTitle(item.title);
      const evaluate = (
        disposition: ListItemDisposition,
        reason: string | LocalizedApplicationMessage,
        remediation: string | LocalizedApplicationMessage | null = null,
        identityId: string | null = null
      ): void => {
        evaluations.push({
          externalKey: item.externalKey,
          title: item.title,
          year: item.year ?? null,
          disposition,
          reason: typeof reason === "string" ? reason : reason.message,
          ...(typeof reason !== "string" && reason.displayMessage ? { reasonMessage: reason.displayMessage } : {}),
          remediation: remediation === null || typeof remediation === "string" ? remediation : remediation.message,
          ...(remediation !== null && typeof remediation !== "string" && remediation.displayMessage ? { remediationMessage: remediation.displayMessage } : {}),
          identityId,
        });
      };

      if (!SUPPORTED_DOMAINS.has(source.domain)) {
        evaluate(
          "UNSUPPORTED",
          successMessage("successMessage.preview.unsupported", { apiValue0: source.domain }),
          successMessage("successMessage.preview.supportRemedy")
        );
        continue;
      }

      const genericBlock = this.acquisitionBlocks?.match({
        domain: source.domain,
        title: item.title,
      });
      if (genericBlock) {
        evaluate(
          "EXCLUDED",
          blockReason(genericBlock),
          successMessage("successMessage.preview.clearExclusion")
        );
        continue;
      }

      const excluded = this.#excludedKeys.get(item.externalKey) ?? this.#excludedTitles.get(norm);
      if (excluded) {
        evaluate(
          "EXCLUDED",
          successMessage(excluded.source_id ? "successMessage.preview.excludedList" : "successMessage.preview.excludedGlobal", { apiValue0: excluded.reason }),
          successMessage("successMessage.preview.removeExclusion")
        );
        continue;
      }

      // §10 — a deliberate removal outranks the feed, and keeps doing so until it is cleared.
      const tombstone = this.#tombstones.get(norm);
      if (tombstone) {
        evaluate(
          "TOMBSTONED",
          successMessage("successMessage.preview.removed", { apiValue0: tombstone.reason }),
          successMessage("successMessage.preview.clearTombstone")
        );
        continue;
      }

      const rejection = rejectedByFilters(item, filters);
      if (rejection) {
        evaluate(
          "POLICY_REJECTED",
          rejection,
          successMessage("successMessage.preview.adjustFilters")
        );
        continue;
      }
      if (
        source.monitor_mode === "future-only" &&
        (item.year == null || item.year < new Date().getUTCFullYear())
      ) {
        evaluate(
          "POLICY_REJECTED",
          successMessage("successMessage.preview.futureOnly")
        );
        continue;
      }
      const matches = [...(this.#existing.get(norm)?.values() ?? [])].filter(
        (e) => item.year == null || e.year == null || e.year === item.year
      );
      if (matches.length > 1) {
        evaluate(
          "AMBIGUOUS",
          successMessage("successMessage.preview.ambiguous", { apiValue0: `${matches.length}` }),
          successMessage("successMessage.preview.disambiguate")
        );
        continue;
      }
      if (matches.length === 1) {
        const match = matches[0]!;
        const itemBlock = this.acquisitionBlocks?.match({
          domain: source.domain,
          resourceRef: match.resourceRef,
          title: item.title,
        });
        if (itemBlock) {
          evaluate(
            "EXCLUDED",
            blockReason(itemBlock),
            successMessage("successMessage.preview.clearExclusion"),
            match.identityId
          );
          continue;
        }
        if (match.monitored || source.monitor_mode === "none") {
          evaluate(
            "ALREADY_EXISTS",
            match.monitored
              ? successMessage("successMessage.preview.existsMonitored")
              : successMessage("successMessage.preview.existsUnchanged"),
            null,
            match.identityId
          );
        } else {
          evaluate(
            "WOULD_MONITOR",
            successMessage("successMessage.preview.wouldMonitor"),
            null,
            match.identityId
          );
        }
        continue;
      }

      if (this.routingProblem) {
        evaluate(
          "POLICY_REJECTED",
          this.routingProblem,
          successMessage("successMessage.preview.routingRemedy")
        );
        continue;
      }
      evaluate("WOULD_ADD", successMessage("successMessage.preview.wouldAdd"));
    }

    const counts = emptyCounts();
    for (const e of evaluations) counts[e.disposition]++;

    return {
      sourceId: source.id,
      sourceName: source.name,
      domain: source.domain,
      readOnly: true,
      items: evaluations,
      counts,
    };
  }
}

export class ListPreviewService {
  constructor(private readonly db: Db) {}

  /** Load each evidence set once; reuse only within the caller's current transaction/snapshot. */
  async prepare(source: ListSourcesTable): Promise<ListPreviewContext> {
    const exclusions = await this.db
      .selectFrom("list_exclusions")
      .selectAll()
      .where((eb) => eb.or([eb("source_id", "=", source.id), eb("source_id", "is", null)]))
      .execute();
    const tombstones = await this.db
      .selectFrom("deletion_tombstones")
      .selectAll()
      .where("cleared_at", "is", null)
      .where("blocks_reacquire", "=", 1)
      .execute();
    return new ListPreviewContext(
      source,
      exclusions,
      tombstones,
      await this.#existingTitles(source.domain),
      await new AcquisitionExclusionRepository(this.db).matcher({ includeTombstones: false }),
      await listRoutingProblem(this.db, source)
    );
  }

  /** Evaluate without changing snapshots, media or policy. */
  async evaluate(
    source: ListSourcesTable,
    items: RemoteListItem[],
    filters: ListFilters = {}
  ): Promise<ListPreview> {
    return (await this.prepare(source)).evaluate(items, filters);
  }

  async #existingTitles(
    domain: string
  ): Promise<
    { identityId: string; resourceRef: string; normalized: string; year: number | null; monitored: boolean }[]
  > {
    if (domain === "movie") {
      const rows = await this.db
        .selectFrom("movies")
        .select(["identity_id", "title", "year", "monitored"])
        .execute();
      return rows.map((r) => ({
        identityId: r.identity_id,
        resourceRef: listIdentityResourceRef(domain, r.identity_id),
        normalized: normalizeTitle(r.title),
        year: r.year,
        monitored: Number(r.monitored) === 1,
      }));
    }
    if (domain === "series") {
      const rows = await this.db
        .selectFrom("series")
        .select(["identity_id", "title", "year", "monitored"])
        .execute();
      return rows.map((r) => ({
        identityId: r.identity_id,
        resourceRef: listIdentityResourceRef(domain, r.identity_id),
        normalized: normalizeTitle(r.title),
        year: r.year,
        monitored: Number(r.monitored) === 1,
      }));
    }
    if (domain === "book") {
      const rows = await this.db
        .selectFrom("works")
        .select(["identity_id", "title", "first_published_year", "monitored"])
        .execute();
      return rows.map((r) => ({
        identityId: r.identity_id,
        resourceRef: listIdentityResourceRef(domain, r.identity_id),
        normalized: normalizeTitle(r.title),
        year: r.first_published_year,
        monitored: Number(r.monitored) === 1,
      }));
    }
    return [];
  }
}

function rejectedByFilters(item: RemoteListItem, filters: ListFilters): LocalizedApplicationMessage | null {
  if ((filters.minYear != null || filters.maxYear != null) && item.year == null) {
    return successMessage("successMessage.preview.yearUnknown");
  }
  if (filters.minYear != null && item.year != null && item.year < filters.minYear) {
    return successMessage("successMessage.preview.beforeMin", { apiValue0: `${item.year}`, apiValue1: `${filters.minYear}` });
  }
  if (filters.maxYear != null && item.year != null && item.year > filters.maxYear) {
    return successMessage("successMessage.preview.afterMax", { apiValue0: `${item.year}`, apiValue1: `${filters.maxYear}` });
  }
  if (
    filters.titleContains &&
    !item.title.toLowerCase().includes(filters.titleContains.toLowerCase())
  ) {
    return successMessage("successMessage.preview.missingTerm", { apiValue0: filters.titleContains });
  }
  if (
    filters.excludeTitleContains &&
    item.title.toLowerCase().includes(filters.excludeTitleContains.toLowerCase())
  ) {
    return successMessage("successMessage.preview.excludedTerm", { apiValue0: filters.excludeTitleContains });
  }
  return null;
}

export const OPERATOR_DELETION_REASONS = [
  "operator_deleted",
  "retention_pruned",
  "duplicate_removed",
  "replaced",
  "policy_removed",
  "other",
] as const;

const REPRESENTATION_SCOPE = "#representation=";
function scopedRef(resourceRef: string, representationSlot?: string | null): string {
  return representationSlot
    ? `${resourceRef}${REPRESENTATION_SCOPE}${encodeURIComponent(representationSlot)}`
    : resourceRef;
}
function splitRef(value: string | null): {
  resourceRef: string | null;
  representationSlot: string | null;
} {
  if (!value) return { resourceRef: null, representationSlot: null };
  const at = value.indexOf(REPRESENTATION_SCOPE);
  return at < 0
    ? { resourceRef: value, representationSlot: null }
    : {
        resourceRef: value.slice(0, at),
        representationSlot: decodeURIComponent(value.slice(at + REPRESENTATION_SCOPE.length)),
      };
}

/** Durable deliberate-deletion fence shared by Import Lists, Search and Hunt. */
export class TombstoneService {
  constructor(private readonly db: Db) {}

  async record(input: {
    title: string;
    year?: number | null;
    reason: DeletionReason;
    resourceRef?: string | null;
    identityId?: string | null;
    representationSlot?: string | null;
    detail?: string | null;
    createdBy?: string | null;
  }): Promise<string> {
    const detail = input.detail?.trim() || null;
    if (input.reason === "other" && !detail) {
      throw new Error("deletion reason 'other' requires a detail");
    }
    if (detail && detail.length > 500)
      throw new Error("deletion tombstone detail exceeds 500 characters");
    const resourceRef = input.resourceRef
      ? scopedRef(input.resourceRef, input.representationSlot)
      : null;
    const existing = resourceRef
      ? await this.db
          .selectFrom("deletion_tombstones")
          .select("id")
          .where("resource_ref", "=", resourceRef)
          .where("cleared_at", "is", null)
          .executeTakeFirst()
      : undefined;
    if (existing) return existing.id;
    const id = randomUUID();
    // Only a DELIBERATE removal blocks a re-add. "storage_offline" means we cannot see the file, not
    // that the operator wanted it gone — re-adding there would be wrong for a different reason, and
    // silently blocking it forever would be worse.
    const deliberate =
      input.reason === "manually_deleted" ||
      input.reason === "representation_retired" ||
      OPERATOR_DELETION_REASONS.includes(
        input.reason as (typeof OPERATOR_DELETION_REASONS)[number]
      );
    await this.db
      .insertInto("deletion_tombstones")
      .values({
        id,
        resource_ref: resourceRef,
        identity_id: input.identityId ?? null,
        title: input.title,
        year: input.year ?? null,
        reason: input.reason,
        detail,
        blocks_reacquire: deliberate ? 1 : 0,
        created_at: nowIso(),
        created_by: input.createdBy ?? null,
        cleared_at: null,
      })
      .execute();
    return id;
  }

  /** Global fences match every slot; representation fences match only their exact slot. */
  async blockFor(
    resourceRef: string,
    representationSlot?: string | null
  ): Promise<{
    id: string;
    reason: DeletionReason;
    detail: string | null;
    representationSlot: string | null;
  } | null> {
    const refs = [resourceRef];
    if (representationSlot) refs.push(scopedRef(resourceRef, representationSlot));
    const row = await this.db
      .selectFrom("deletion_tombstones")
      .select(["id", "resource_ref", "reason", "detail"])
      .where("resource_ref", "in", refs)
      .where("cleared_at", "is", null)
      .where("blocks_reacquire", "=", 1)
      .orderBy("created_at", "desc")
      .executeTakeFirst();
    if (!row) return null;
    return {
      id: row.id,
      reason: row.reason,
      detail: row.detail,
      representationSlot: splitRef(row.resource_ref).representationSlot,
    };
  }

  async clear(id: string): Promise<boolean> {
    const result = await this.db
      .updateTable("deletion_tombstones")
      .set({ cleared_at: nowIso() })
      .where("id", "=", id)
      .where("cleared_at", "is", null)
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0) > 0;
  }

  async list(limit = 200): Promise<
    {
      id: string;
      resourceRef: string | null;
      representationSlot: string | null;
      title: string;
      reason: string;
      detail: string | null;
      blocksReacquire: boolean;
      createdAt: string;
    }[]
  > {
    const rows = await this.db
      .selectFrom("deletion_tombstones")
      .selectAll()
      .where("cleared_at", "is", null)
      .orderBy("created_at", "desc")
      .limit(limit)
      .execute();
    return rows.map((r) => {
      const scope = splitRef(r.resource_ref);
      return {
        id: r.id,
        resourceRef: scope.resourceRef,
        representationSlot: scope.representationSlot,
        title: r.title,
        reason: r.reason,
        detail: r.detail,
        blocksReacquire: Number(r.blocks_reacquire) === 1,
        createdAt: r.created_at,
      };
    });
  }
}
