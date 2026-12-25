import type { ApiMessageDescriptor, LocalizedApplicationMessage } from "@mediarr/contracts/core";
import { successDescriptor, successMessage } from "@mediarr/contracts/success-messages";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Db, ListSourcesTable } from "@mediarr/database";
import { lockQualityProfileReferences, nowIso, sql } from "@mediarr/database";
import {
  BookRepository,
  ensureRoutedRepresentationProfile,
  IdentityRepository,
  MetadataRepository,
  MovieRepository,
  RepresentationAssignmentError,
  SeriesRepository,
  AcquisitionExclusionRepository,
} from "@mediarr/domain";
import { ListPreviewContext, ListPreviewService, type RemoteListItem } from "@mediarr/metadata";

export interface MaterializedListItem {
  externalKey: string;
  identityId: string | null;
  status: "added" | "monitored" | "existing" | "skipped";
  reason: string;
  reasonMessage?: ApiMessageDescriptor | undefined;
}
export interface ListMaterializationResult {
  sourceId: string;
  added: number;
  monitored: number;
  existing: number;
  skipped: number;
  items: MaterializedListItem[];
  errors: string[];
  /** ST062: new titles held back because the per-run limit was reached */
  held: number;
}
const filtersSchema = z
  .object({
    minYear: z.number().finite().nullable().optional(),
    maxYear: z.number().finite().nullable().optional(),
    titleContains: z.string().nullable().optional(),
    excludeTitleContains: z.string().nullable().optional(),
  })
  .strict();

function parseFilters(raw: string) {
  const parsedFilters = filtersSchema.parse(JSON.parse(raw));
  return {
    ...(parsedFilters.minYear !== undefined ? { minYear: parsedFilters.minYear } : {}),
    ...(parsedFilters.maxYear !== undefined ? { maxYear: parsedFilters.maxYear } : {}),
    ...(parsedFilters.titleContains !== undefined
      ? { titleContains: parsedFilters.titleContains }
      : {}),
    ...(parsedFilters.excludeTitleContains !== undefined
      ? { excludeTitleContains: parsedFilters.excludeTitleContains }
      : {}),
  };
}

/**
 * The setup that carries the list's own folder and quality profile to a new title. A null id keeps
 * the domain default; a problem means the title must stay out instead of landing somewhere else.
 */
async function listTitleSetup(
  trx: Db,
  source: ListSourcesTable,
  domain: "movie" | "series"
): Promise<{ id: string | null; problem: string | null }> {
  const rootFolderId = source.target_root || null;
  const qualityProfileId = source.quality_profile_id || null;
  if (rootFolderId === null && qualityProfileId === null) return { id: null, problem: null };
  const profile = await trx
    .selectFrom("quality_profiles")
    .select("name")
    .where("id", "=", qualityProfileId ?? "")
    .executeTakeFirst();
  const folder = await trx
    .selectFrom("root_folders")
    .select("label")
    .where("id", "=", rootFolderId ?? "")
    .executeTakeFirst();
  const name = ["Import list", profile?.name, folder?.label].filter(Boolean).join(" · ");
  try {
    const routing = { qualityProfileId, rootFolderId };
    return { id: await ensureRoutedRepresentationProfile(trx, domain, routing, name), problem: null };
  } catch (error) {
    if (error instanceof RepresentationAssignmentError) return { id: null, problem: error.message };
    throw error;
  }
}

/**
 * Materialize the durable PRESENT snapshot, including previously synced unresolved items. Library
 * creation, monitoring and snapshot resolution commit together. The DB lock serializes list writers
 * across sources so two feeds proposing the same new title cannot both create it from stale reads.
 * This function performs no file operations or external requests; any book-author lookup runs first.
 */
export async function materializeListSource(
  db: Db,
  sourceId: string,
  options: {
    signal?: AbortSignal;
    /** Required for the internal linked-account source; re-proves policy/actor/account in this TX. */
    assertActive?: (transaction: Db) => Promise<void>;
    resolveBookAuthor?: (item: RemoteListItem, source: ListSourcesTable) => Promise<string | null>;
  } = {}
): Promise<ListMaterializationResult> {
  const check = () => options.signal?.throwIfAborted();
  check();
  const authorEvidence = new Map<
    string,
    { title: string; year: number | null; authorId: string; authorName: string }
  >();
  if (options.resolveBookAuthor) {
    // Claim a bounded, rotating batch before network I/O. A failed or interrupted batch advances
    // too: permanently ambiguous titles must not starve later entries on every scheduled run.
    // Only this source is locked, and its transaction ends before any author provider is called.
    const batch = await db.transaction().execute(async (trx) => {
      check();
      await trx
        .updateTable("list_sources")
        .set({ name: sql.ref("name") })
        .where("id", "=", sourceId)
        .execute();
      const source = await trx
        .selectFrom("list_sources")
        .selectAll()
        .where("id", "=", sourceId)
        .executeTakeFirstOrThrow();
      if (source.domain !== "book" || Number(source.enabled) !== 1) return null;
      const items = await trx
        .selectFrom("list_items")
        .selectAll()
        .where("source_id", "=", sourceId)
        .where("absent_since", "is", null)
        .where("resolved_identity_id", "is", null)
        .orderBy("id")
        .execute();
      const cursorKey = `internal.list-author-cursor:${sourceId}`;
      const cursor = await trx
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", cursorKey)
        .executeTakeFirst();
      const after = cursor ? items.findIndex((item) => item.id > cursor.value) : 0;
      const start = after < 0 ? 0 : after;
      const rotated = [...items.slice(start), ...items.slice(0, start)];
      const authorPreview = await new ListPreviewService(trx).prepare(source);
      const authorFilters = parseFilters(source.filters);
      const selected: typeof items = [];
      for (const item of rotated) {
        check();
        const candidate = {
          externalKey: item.external_key,
          title: item.title,
          ...(item.year == null ? {} : { year: item.year }),
        };
        const evaluation = authorPreview.evaluate([candidate], authorFilters).items[0];
        if (evaluation?.disposition !== "WOULD_ADD") continue;
        selected.push(item);
        if (selected.length === 50) break;
      }
      const last = selected.at(-1);
      if (last) {
        const updatedAt = nowIso();
        await trx
          .insertInto("app_settings")
          .values({ key: cursorKey, value: last.id, updated_at: updatedAt })
          .onConflict((oc) =>
            oc.column("key").doUpdateSet({ value: last.id, updated_at: updatedAt })
          )
          .execute();
      }
      check();
      return { source, items: selected };
    });
    if (batch) {
      for (const item of batch.items) {
        check();
        const authorId = await options.resolveBookAuthor(
          {
            externalKey: item.external_key,
            title: item.title,
            ...(item.year == null ? {} : { year: item.year }),
          },
          batch.source
        );
        check();
        if (authorId) {
          const author = await db
            .selectFrom("authors")
            .select("name")
            .where("identity_id", "=", authorId)
            .executeTakeFirst();
          if (author)
            authorEvidence.set(item.id, {
              title: item.title,
              year: item.year,
              authorId,
              authorName: author.name,
            });
        }
      }
    }
  }
  return db.transaction().execute(async (trx) => {
    check();
    await trx
      .insertInto("app_settings")
      .values({ key: "internal.list-materialization-lock", value: "1", updated_at: nowIso() })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: "1", updated_at: nowIso() }))
      .execute();
    await trx
      .updateTable("list_sources")
      .set({ name: sql.ref("name") })
      .where("id", "=", sourceId)
      .execute();
    const source = await trx
      .selectFrom("list_sources")
      .selectAll()
      .where("id", "=", sourceId)
      .executeTakeFirstOrThrow();
    const exactAccountSource = source.kind === "trakt-account-watchlist";
    if (exactAccountSource) {
      if (!options.assertActive || !["movie", "series"].includes(source.domain))
        throw new Error("Linked watchlist requires current account authority");
      await options.assertActive(trx);
    }
    const result: ListMaterializationResult = {
      sourceId,
      added: 0,
      monitored: 0,
      existing: 0,
      skipped: 0,
      items: [],
      errors: [],
      held: 0,
    };
    const runLimit = Math.max(0, Number(source.max_additions_per_run ?? 25));
    if (Number(source.enabled) !== 1) {
      result.errors.push("List is paused; no items were materialized.");
      return result;
    }
    if (!["all", "future-only", "none"].includes(source.monitor_mode))
      throw new Error("Unsupported list monitoring mode");
    const filters = parseFilters(source.filters);
    let snapshotQuery = trx
      .selectFrom("list_items")
      .selectAll()
      .where("source_id", "=", sourceId)
      .where("absent_since", "is", null)
      .orderBy("first_seen_at")
      .orderBy("id");
    if (exactAccountSource) snapshotQuery = snapshotQuery.limit(5001);
    const snapshots = await snapshotQuery.execute();
    if (exactAccountSource && snapshots.length > 5000) throw new Error("Linked watchlist exceeds its bounded snapshot limit");
    // A conflict remains authoritative even after one duplicate alias disappeared. Filter by this
    // source's current keys in SQL: one indexed bounded read, no title matching or full graph walk.
    const conflictedKeys = new Set(exactAccountSource ? (await trx.selectFrom("identity_conflicts").select("value").distinct()
      .where("provider", "=", "tmdb").where("namespace", "=", source.domain).where("status", "=", "open")
      .where("value", "in", trx.selectFrom("list_items").select(sql<string>`substr(external_key, 6)`.as("provider_id"))
        .where("source_id", "=", sourceId).where("absent_since", "is", null).where("external_key", "like", "tmdb:%"))
      .limit(5001).execute()).map(row => `tmdb:${row.value}`) : []);
    const identities = new IdentityRepository(trx);
    const blocks = exactAccountSource ? await new AcquisitionExclusionRepository(trx).matcher() : null;
    const preview = exactAccountSource ? new ListPreviewContext(source,
      await trx.selectFrom("list_exclusions").selectAll().where(eb => eb.or([
        eb("source_id", "=", source.id), eb("source_id", "is", null),
      ])).execute(),
      await trx.selectFrom("deletion_tombstones").selectAll().where("cleared_at", "is", null)
        .where("blocks_reacquire", "=", 1).execute(), [], blocks) : await new ListPreviewService(trx).prepare(source);
    // One line for the whole list; every title held out for it says why in its own result.
    if (preview.routingProblem) result.errors.push(preview.routingProblem.message);
    // Resolved at the first new title and shared by the rest of this run.
    let setup: Awaited<ReturnType<typeof listTitleSetup>> | null = null;
    for (const item of snapshots) {
      check();
      const claimed = await trx
        .updateTable("list_items")
        .set({ last_seen_at: sql.ref("last_seen_at") })
        .where("id", "=", item.id)
        .where("absent_since", "is", null)
        .executeTakeFirst();
      if (Number(claimed.numUpdatedRows) === 0) continue;
      const remote = {
        externalKey: item.external_key,
        title: item.title,
        ...(item.year == null ? {} : { year: item.year }),
      };
      const evaluation = preview.evaluate([remote], filters).items[0]!;
      const skip = (value: string | LocalizedApplicationMessage, error = false) => {
        const why = typeof value === "string" ? value : value.message;
        result.skipped++;
        result.items.push({
          externalKey: item.external_key,
          identityId: item.resolved_identity_id,
          status: "skipped",
          reason: why,
          ...(typeof value !== "string" && value.displayMessage ? { reasonMessage: value.displayMessage } : {}),
        });
        if (error) result.errors.push(`${item.title}: ${why}`);
      };
      let exactProviderId: string | null = null;
      if (exactAccountSource) {
        if (conflictedKeys.has(item.external_key)) { skip("IDENTITY_CONFLICT: current provider binding has an unresolved canonical conflict", true); continue; }
        const key = /^tmdb:([1-9]\d{0,14})$/.exec(item.external_key);
        if (!key || !Number.isSafeInteger(Number(key[1]))) {
          skip("PROVIDER_ID_REQUIRED: current Trakt item has no supported exact TMDB identity", true);
          continue;
        }
        exactProviderId = key[1]!;
        const matches = await identities.findByExternalAlias("tmdb", source.domain, exactProviderId);
        if (matches.length > 1) { skip("AMBIGUOUS: provider identity has multiple canonical bindings", true); continue; }
        const exactId = matches[0] ?? null;
        if (exactId) {
          const table = source.domain === "movie" ? "movies" : "series";
          const owner = await trx.selectFrom(table).innerJoin("media_identities as mi", "mi.id", `${table}.identity_id`)
            .select([`${table}.monitored`, "mi.kind"]).where(`${table}.identity_id`, "=", exactId).executeTakeFirst();
          if (!owner || owner.kind !== source.domain) { skip("IDENTITY_CONFLICT: exact provider binding has another domain", true); continue; }
          if (blocks?.match({ domain: source.domain, resourceRef: `${source.domain}:${exactId}`, title: item.title })) {
            skip("EXCLUDED: current canonical acquisition block remains active"); continue;
          }
          if (["WOULD_ADD", "WOULD_MONITOR", "ALREADY_EXISTS"].includes(evaluation.disposition))
            evaluation.disposition = Number(owner.monitored) === 1 || source.monitor_mode === "none" ? "ALREADY_EXISTS" : "WOULD_MONITOR";
        }
        // No title/translated-title/year comparison can select another canonical identity.
        evaluation.identityId = exactId;
      }
      if (!["WOULD_ADD", "WOULD_MONITOR", "ALREADY_EXISTS"].includes(evaluation.disposition)) {
        skip(
          { message: `${evaluation.disposition}: ${evaluation.reason}`, displayMessage: evaluation.reasonMessage },
          ["AMBIGUOUS", "UNSUPPORTED"].includes(evaluation.disposition)
        );
        continue;
      }
      if (item.resolved_identity_id) {
        const removed = await trx
          .selectFrom("deletion_tombstones")
          .select(["id"])
          .where("identity_id", "=", item.resolved_identity_id)
          .where("cleared_at", "is", null)
          .where("blocks_reacquire", "=", 1)
          .executeTakeFirst();
        if (removed) {
          skip(successMessage("successMessage.list.tombstoned"));
          continue;
        }
      }
      const kind = source.domain === "book" ? "work" : source.domain;
      let identityId = evaluation.identityId;
      if (item.resolved_identity_id) {
        const linked = await trx
          .selectFrom("media_identities")
          .select(["id", "kind"])
          .where("id", "=", item.resolved_identity_id)
          .executeTakeFirst();
        if (linked && linked.kind !== kind) {
          skip(successMessage("successMessage.list.wrongDomain"), true);
          continue;
        }
        if (linked && identityId && linked.id !== identityId) {
          skip(
            successMessage("successMessage.list.changedIdentity"),
            true
          );
          continue;
        }
        if (linked && !identityId) {
          skip(
            successMessage("successMessage.list.unmatchedIdentity"),
            true
          );
          continue;
        }
        if (linked) identityId = linked.id;
      }
      const shouldMonitor = source.monitor_mode !== "none";
      let status: MaterializedListItem["status"] = "existing";
      // ST062: past the per-run limit a new title stays unresolved in the snapshot for a later run
      if (!identityId && result.added >= runLimit) {
        result.held++;
        result.skipped++;
        result.items.push({
          externalKey: item.external_key,
          identityId: null,
          status: "skipped",
          reason: `Per-run limit of ${runLimit} reached; kept for the next run`,
        });
        continue;
      }
      if (!identityId) {
        const input = {
          title: item.title,
          ...(item.year == null ? {} : { year: item.year }),
          monitored: shouldMonitor,
        };
        if (source.domain === "movie" || source.domain === "series") {
          setup ??= await listTitleSetup(trx, source, source.domain);
          if (setup.problem) {
            if (!result.errors.includes(setup.problem)) result.errors.push(setup.problem);
            skip(`POLICY_REJECTED: ${setup.problem}`);
            continue;
          }
        }
        const representationProfileId = setup?.id ?? null;
        if (source.domain === "movie") identityId = await new MovieRepository(trx).create({ ...input, representationProfileId });
        else if (source.domain === "series")
          identityId = await new SeriesRepository(trx).create({ ...input, representationProfileId });
        else if (source.domain === "book") {
          const evidence = authorEvidence.get(item.id);
          const author =
            evidence && evidence.title === item.title && evidence.year === item.year
              ? await trx
                  .selectFrom("authors")
                  .select(["identity_id", "name"])
                  .where("identity_id", "=", evidence.authorId)
                  .executeTakeFirst()
              : undefined;
          if (!author || author.name !== evidence?.authorName) {
            skip(
              successMessage("successMessage.list.authorRequired"),
              true
            );
            continue;
          }
          identityId = await new BookRepository(trx).addWork(author.identity_id, {
            title: item.title,
            ...(item.year == null ? {} : { firstPublishedYear: item.year }),
          });
          await trx
            .updateTable("works")
            .set({ monitored: shouldMonitor ? 1 : 0 })
            .where("identity_id", "=", identityId)
            .execute();
          // Work monitoring is the source policy gate. Its default format remains desired even
          // when the Work starts unmonitored, so none -> all does not leave it silently unhunted.
          // Creation is atomic with the Work: replays never replace operator-edited targets.
          // A book reaches a quality profile through its format target, so the list's goes there.
          const now = nowIso();
          await lockQualityProfileReferences(trx, [source.quality_profile_id]);
          await trx
            .insertInto("book_format_targets")
            .values({
              id: randomUUID(),
              work_identity_id: identityId,
              quality_profile_id: source.quality_profile_id,
              edition_id: null,
              format: "epub",
              requirement: "required",
              monitored: 1,
              state: "wanted",
              fulfilled_asset_id: null,
              last_evaluated_at: now,
              created_at: now,
              updated_at: now,
            })
            .execute();
        } else {
          skip("UNSUPPORTED: domain cannot be materialized", true);
          continue;
        }
        status = "added";
        if (exactProviderId) {
          const bound = await identities.setExternalAlias(identityId, { provider: "tmdb", namespace: source.domain, value: exactProviderId });
          if (bound.conflictId) throw new Error("Trakt watchlist provider identity changed during admission");
        }
        // Keep what the list asked for as evidence beside the setup or format target it was given.
        // Only a title added here gets it: an existing title keeps its own folder and profile.
        await new MetadataRepository(trx).setField(
          identityId,
          `importList:${source.id}`,
          {
            targetRoot: source.target_root,
            qualityProfileId: source.quality_profile_id,
            tags: JSON.parse(source.tags),
            monitorMode: source.monitor_mode,
          },
          { provider: "import-list", sourceId }
        );
      } else if (shouldMonitor) {
        const table =
          source.domain === "movie" ? "movies" : source.domain === "series" ? "series" : "works";
        const row = await trx
          .selectFrom(table)
          .select(["monitored"])
          .where("identity_id", "=", identityId)
          .executeTakeFirst();
        if (!row) {
          skip("IDENTITY_CONFLICT: identity has no matching library entity", true);
          continue;
        }
        if (Number(row.monitored) !== 1) {
          await trx
            .updateTable(table)
            .set({ monitored: 1 })
            .where("identity_id", "=", identityId)
            .execute();
          status = "monitored";
        }
      }
      // Namespace includes the snapshot key hash because multiple source keys may legitimately
      // resolve to one Work; one cannot overwrite another's provenance alias.
      const namespace = `${sourceId}:${createHash("sha256").update(item.external_key).digest("hex")}`;
      const alias = await identities.setExternalAlias(identityId, {
        provider: "import-list",
        namespace,
        value: item.external_key,
      });
      if (alias.conflictId)
        throw new Error("Import-list provenance identity conflict; transaction rolled back");
      await trx
        .updateTable("list_items")
        .set({ resolved_identity_id: identityId })
        .where("id", "=", item.id)
        .where("absent_since", "is", null)
        .execute();
      if (status === "added" && !exactAccountSource) preview.recordIdentity(identityId, remote, shouldMonitor);
      else if (status === "monitored") preview.recordMonitoring(identityId, true);
      result[status]++;
      result.items.push({
        externalKey: item.external_key,
        identityId,
        status,
        reasonMessage: successDescriptor(status === "added" ? "successMessage.list.added" : status === "monitored" ? "successMessage.list.monitored" : "successMessage.list.existing"),
        reason:
          status === "added"
            ? "Added from the current list snapshot"
            : status === "monitored"
              ? "Monitoring enabled by list policy"
              : "Existing library identity preserved",
      });
    }
    check();
    if (exactAccountSource) await options.assertActive!(trx);
    return result;
  });
}
