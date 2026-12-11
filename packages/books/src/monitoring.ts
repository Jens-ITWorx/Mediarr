import { randomUUID } from "node:crypto";
import type { Db } from "@mediarr/database";
import {
  lockBookIsbnWrite,
  lockQualityProfileReferences,
  nowIso,
  QualityProfileReferenceError,
} from "@mediarr/database";
import { SUPPORTED_FORMATS, type DesiredFormat } from "./acquire.js";
import { sql } from "@mediarr/database";
import { withRepresentationWrite } from "@mediarr/domain";

export class BookTargetError extends Error {
  constructor(
    message: string,
    readonly statusCode: 404 | 409
  ) {
    super(message);
    this.name = "BookTargetError";
  }
}

/** Edition IDs do not carry the caller's Work scope; prove that scope before creating intent. */
export async function assertBookTarget(
  db: Db,
  workIdentityId: string,
  editionId: string | null
): Promise<void> {
  const work = await db
    .selectFrom("works")
    .select("identity_id")
    .where("identity_id", "=", workIdentityId)
    .executeTakeFirst();
  if (!work) throw new BookTargetError("Work not found", 404);
  if (editionId === null) return;
  const edition = await db
    .selectFrom("book_editions")
    .select("work_identity_id")
    .where("id", "=", editionId)
    .executeTakeFirst();
  if (!edition) throw new BookTargetError("Edition not found", 404);
  if (edition.work_identity_id !== workIdentityId)
    throw new BookTargetError("The selected Edition does not belong to this Work", 409);
}

/**
 * Books monitoring (§3).
 *
 * The unit of "wanted" is a FORMAT, not a book. A monitored Work can require an EPUB and merely
 * prefer a PDF, and those two states move independently — EPUB fulfilled while PDF is still missing.
 * Collapsing them into "the book exists" is what makes a library quietly stop hunting the format the
 * operator actually reads.
 *
 * Fulfilment is DERIVED from what is actually on disk (`edition_format_assets` → `file_assets`), and
 * re-derived on every recompute, so deleting a file makes its format wanted again without any
 * bookkeeping of its own.
 */

export interface BookFormatTarget {
  id: string;
  workIdentityId: string;
  editionId: string | null;
  qualityProfileId: string | null;
  format: DesiredFormat;
  requirement: "required" | "optional";
  monitored: boolean;
  state: "wanted" | "fulfilled";
  fulfilledAssetId: string | null;
}

export type BookFormatIntentSnapshot = Pick<
  BookFormatTarget,
  "id" | "format" | "editionId" | "qualityProfileId" | "requirement" | "monitored"
>;

function intentSnapshot(targets: readonly BookFormatIntentSnapshot[]): string {
  return JSON.stringify(
    targets
      .map(({ id, format, editionId, qualityProfileId, requirement, monitored }) => ({
        id,
        format,
        editionId,
        qualityProfileId,
        requirement,
        monitored,
      }))
      .sort((a, b) => a.format.localeCompare(b.format) || a.id.localeCompare(b.id))
  );
}

/** Shared writer order for target-set replacement and an individual edition choice. */
async function lockBookWork(db: Db, workIdentityId: string): Promise<void> {
  const result = await db
    .updateTable("works")
    .set((eb) => ({ identity_id: eb.ref("identity_id") }))
    .where("identity_id", "=", workIdentityId)
    .executeTakeFirst();
  if (Number(result.numUpdatedRows) !== 1) throw new BookTargetError("Work not found", 404);
}

export interface WantedBookFormat {
  workIdentityId: string;
  workTitle: string;
  authorName: string | null;
  editionId: string | null;
  qualityProfileId: string | null;
  isbn: string | null;
  format: DesiredFormat;
  requirement: "required" | "optional";
  /** the durable acquisition target for this wanted format */
  resourceRef: string;
}

export class BookMonitoringService {
  constructor(private readonly db: Db) {}

  /**
   * Declare the formats a work should have. Replaces the set for that work: a format the operator
   * removed must stop being hunted, and leaving stale targets behind is how a library keeps chasing
   * something nobody asked for any more.
   */
  async setTargets(
    workIdentityId: string,
    targets: {
      format: DesiredFormat;
      requirement?: "required" | "optional";
      editionId?: string | null;
      qualityProfileId?: string | null;
      monitored?: boolean;
    }[],
    expectedTargets?: readonly BookFormatIntentSnapshot[],
    authorize?: (transaction: Db) => Promise<void>,
    validateProfile?: (transaction: Db, profileId: string) => Promise<void>
  ): Promise<BookFormatTarget[]> {
    const now = nowIso();
    const replace = async (trx: Db) => {
      await lockBookWork(trx, workIdentityId);
      await authorize?.(trx);
      // A boolean projection cannot witness an invalid stored integer. Preserve that evidence
      // instead of accepting a fabricated `false` snapshot and normalizing it through replacement.
      const currentMonitoring = await trx
        .selectFrom("book_format_targets")
        .selectAll()
        .where("work_identity_id", "=", workIdentityId)
        .execute();
      if (currentMonitoring.some((row) => row.monitored !== 0 && row.monitored !== 1))
        throw new BookTargetError(
          "Stored format monitoring is invalid. Review the persisted format targets before saving.",
          409
        );
      if (expectedTargets !== undefined) {
        const current = await new BookMonitoringService(trx).targetsFor(workIdentityId);
        if (intentSnapshot(current) !== intentSnapshot(expectedTargets))
          throw new BookTargetError(
            "Desired formats changed. Review the current formats before saving again.",
            409
          );
      }
      for (const editionId of new Set(
        targets.map((t) => t.editionId).filter((id): id is string => id != null)
      ))
        await assertBookTarget(trx, workIdentityId, editionId);
      const profileIds = [...new Set(targets.map((target) => target.qualityProfileId))].filter(
        (id): id is string => id != null
      );
      if (profileIds.some((id) => typeof id !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(id)))
        throw new BookTargetError("The selected Book quality profile is unavailable.", 409);
      try {
        // Hold the complete sorted set before validation or target replacement; keep Work first.
        await lockQualityProfileReferences(trx, profileIds);
      } catch (error) {
        if (error instanceof QualityProfileReferenceError)
          throw new BookTargetError("The selected Book quality profile is unavailable.", 409);
        throw error;
      }
      for (const profileId of profileIds) await validateProfile?.(trx, profileId);
      await authorize?.(trx);
      const slot = (target: { format: string; editionId?: string | null }) => JSON.stringify([target.format, target.editionId ?? null]);
      const existingBySlot = new Map(currentMonitoring.map(row => [slot({ format: row.format, editionId: row.edition_id }), row]));
      if (existingBySlot.size !== currentMonitoring.length || new Set(targets.map(slot)).size !== targets.length)
        throw new BookTargetError("Format targets are ambiguous. Review duplicate edition/format targets before saving.", 409);
      const retained = new Set(targets.map(slot));
      for (const row of currentMonitoring) {
        if (!retained.has(slot({ format: row.format, editionId: row.edition_id })))
          await trx.deleteFrom("book_format_targets").where("id", "=", row.id).where("work_identity_id", "=", workIdentityId).execute();
      }
      for (const t of targets) {
        const existing = existingBySlot.get(slot(t));
        const intent = { quality_profile_id: t.qualityProfileId ?? null, requirement: t.requirement ?? "required", monitored: t.monitored === false ? 0 : 1 };
        if (existing) {
          if (existing.quality_profile_id !== intent.quality_profile_id || existing.requirement !== intent.requirement || existing.monitored !== intent.monitored)
            await trx.updateTable("book_format_targets").set({ ...intent, updated_at: now }).where("id", "=", existing.id).where("work_identity_id", "=", workIdentityId).execute();
          continue;
        }
        await trx
          .insertInto("book_format_targets")
          .values({
            id: randomUUID(),
            work_identity_id: workIdentityId,
            edition_id: t.editionId ?? null,
            quality_profile_id: t.qualityProfileId ?? null,
            format: t.format,
            requirement: t.requirement ?? "required",
            monitored: t.monitored === false ? 0 : 1,
            state: "wanted",
            fulfilled_asset_id: null,
            last_evaluated_at: null,
            created_at: now,
            updated_at: now,
          })
          .execute();
      }
      const current = await new BookMonitoringService(trx).recompute(workIdentityId);
      await authorize?.(trx);
      return current;
    };
    // Add composes target creation with identities in its own transaction.
    // Standalone replacement also commits recomputation with the target set.
    const admitted = async (trx: Db) => {
      await lockBookIsbnWrite(trx);
      return withRepresentationWrite(trx, replace);
    };
    return this.db.isTransaction ? admitted(this.db) : this.db.transaction().execute(admitted);
  }

  /** Change only future acquisition intent; keep target identity, monitoring and other formats. */
  async setEdition(
    workIdentityId: string,
    format: DesiredFormat,
    input: { targetId: string; expectedEditionId: string | null; editionId: string | null }
  ): Promise<BookFormatTarget[]> {
    const pin = async (trx: Db) => {
      await lockBookIsbnWrite(trx);
      await lockBookWork(trx, workIdentityId);
      const current = await trx
        .selectFrom("book_format_targets")
        .selectAll()
        .where("id", "=", input.targetId)
        .where("work_identity_id", "=", workIdentityId)
        .where("format", "=", format)
        .executeTakeFirst();
      if (!current || current.edition_id !== input.expectedEditionId)
        throw new BookTargetError(
          "The edition binding changed. Review the current format before choosing again.",
          409
        );
      await assertBookTarget(trx, workIdentityId, input.editionId);
      const duplicate = await trx
        .selectFrom("book_format_targets")
        .select("id")
        .where("work_identity_id", "=", workIdentityId)
        .where("format", "=", format)
        .where("id", "!=", input.targetId)
        .where("edition_id", input.editionId === null ? "is" : "=", input.editionId)
        .executeTakeFirst();
      if (duplicate)
        throw new BookTargetError(
          "This format already has a target for the selected edition. Review the existing targets.",
          409
        );
      const result = await trx
        .updateTable("book_format_targets")
        .set({
          edition_id: input.editionId,
          state: "wanted",
          fulfilled_asset_id: null,
          last_evaluated_at: null,
          updated_at: nowIso(),
        })
        .where("id", "=", input.targetId)
        .where("work_identity_id", "=", workIdentityId)
        .where("format", "=", format)
        .where("edition_id", input.expectedEditionId === null ? "is" : "=", input.expectedEditionId)
        .executeTakeFirst();
      if (Number(result.numUpdatedRows) !== 1)
        throw new BookTargetError(
          "The edition binding changed. Review the current format before choosing again.",
          409
        );
      return new BookMonitoringService(trx).recompute(workIdentityId, input.targetId);
    };
    return this.db.isTransaction ? pin(this.db) : this.db.transaction().execute(pin);
  }

  async targetsFor(workIdentityId: string): Promise<BookFormatTarget[]> {
    const rows = await this.db
      .selectFrom("book_format_targets")
      .selectAll()
      .where("work_identity_id", "=", workIdentityId)
      .orderBy("format")
      .execute();
    return rows.map((r) => ({
      id: r.id,
      workIdentityId: r.work_identity_id,
      editionId: r.edition_id,
      qualityProfileId: r.quality_profile_id,
      format: r.format as DesiredFormat,
      requirement: r.requirement,
      monitored: Number(r.monitored) === 1,
      state: r.state,
      fulfilledAssetId: r.fulfilled_asset_id,
    }));
  }

  /**
   * Re-derive fulfilment from the files that actually exist. A target pinned to an edition is only
   * satisfied by THAT edition; an unpinned target is satisfied by any edition of the work, which is
   * the difference between "I want this book in EPUB" and "I want the illustrated edition in EPUB".
   */
  async recompute(workIdentityId: string, targetId?: string): Promise<BookFormatTarget[]> {
    const targets = await this.db
      .selectFrom("book_format_targets")
      .selectAll()
      .where("work_identity_id", "=", workIdentityId)
      .execute();
    if (targets.length === 0) return [];

    const assets = await this.db
      .selectFrom("edition_format_assets")
      .innerJoin("book_editions", "book_editions.id", "edition_format_assets.edition_id")
      .innerJoin("file_assets", "file_assets.id", "edition_format_assets.file_asset_id")
      .select([
        "edition_format_assets.edition_id as edition_id",
        "edition_format_assets.format as format",
        "edition_format_assets.file_asset_id as file_asset_id",
        "file_assets.missing_since as missing_since",
      ])
      .where("book_editions.work_identity_id", "=", workIdentityId)
      .execute();

    const now = nowIso();
    for (const target of targets) {
      if (targetId !== undefined && target.id !== targetId) continue;
      // a file recorded as missing does not satisfy anything — the format becomes wanted again
      const satisfies = (asset: (typeof assets)[number]) => asset.missing_since === null &&
        asset.format.toLowerCase() === target.format.toLowerCase() && (target.edition_id === null || asset.edition_id === target.edition_id);
      const match = assets.find(asset => asset.file_asset_id === target.fulfilled_asset_id && satisfies(asset)) ?? assets.find(satisfies);
      const state = match ? "fulfilled" : "wanted";
      if (target.last_evaluated_at !== null && target.state === state && target.fulfilled_asset_id === (match?.file_asset_id ?? null)) continue;
      await this.db
        .updateTable("book_format_targets")
        .set({
          state,
          fulfilled_asset_id: match?.file_asset_id ?? null,
          last_evaluated_at: now,
          updated_at: now,
        })
        .where("id", "=", target.id)
        // A calculation for the previous pin cannot set fulfilment for a newer edition choice.
        .where("edition_id", target.edition_id === null ? "is" : "=", target.edition_id)
        .execute();
    }
    return this.targetsFor(workIdentityId);
  }

  /** Resolve a unique current manual target server-side; callers retain the resulting exact receipt. */
  async manualIntent(resourceRef: string, format: string) {
    const [kind, id] = resourceRef.split(":");
    if (!id) return null;
    const edition =
      kind === "book-edition"
        ? await this.db
            .selectFrom("book_editions")
            .select("work_identity_id")
            .where("id", "=", id)
            .executeTakeFirst()
        : null;
    const workId = kind === "book-work" ? id : edition?.work_identity_id;
    if (!workId) return null;
    const targets = await this.db
      .selectFrom("book_format_targets")
      .select("id")
      .where("work_identity_id", "=", workId)
      .where("format", "=", format)
      .execute();
    if (targets.length > 1) return null;
    return this.acquisitionIntent(resourceRef, format, targets[0]?.id ?? null, true);
  }

  /** Manual search can override paused/fulfilled intent, but cannot inherit a changed target. */
  async acquisitionIntent(
    resourceRef: string,
    format: string,
    targetId: string | null,
    manual = false
  ): Promise<{
    targetId: string | null;
    qualityProfileId: string | null;
    snapshot: string;
  } | null> {
    if (!SUPPORTED_FORMATS.includes(format as DesiredFormat)) return null;
    const [kind, id] = resourceRef.split(":");
    if (!id || (kind !== "book-work" && kind !== "book-edition")) return null;
    const edition =
      kind === "book-edition"
        ? await this.db
            .selectFrom("book_editions")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst()
        : null;
    if (kind === "book-edition" && (!edition || edition.kind !== "ebook")) return null;
    const workId = edition?.work_identity_id ?? id;
    const parent = await this.db
      .selectFrom("works")
      .innerJoin("authors", "authors.identity_id", "works.author_identity_id")
      .innerJoin("media_identities as wi", "wi.id", "works.identity_id")
      .innerJoin("media_identities as ai", "ai.id", "authors.identity_id")
      .select([
        "works.identity_id as workId",
        "authors.identity_id as authorId",
        "works.monitored as workMonitored",
        "authors.monitored as authorMonitored",
      ])
      .where("works.identity_id", "=", workId)
      .where("wi.kind", "=", "work")
      .where("ai.kind", "=", "author")
      .executeTakeFirst();
    if (
      !parent ||
      ![0, 1].includes(parent.workMonitored) ||
      ![0, 1].includes(parent.authorMonitored) ||
      (edition && ![0, 1].includes(edition.monitored))
    )
      return null;
    const targets = await this.db
      .selectFrom("book_format_targets")
      .selectAll()
      .where("work_identity_id", "=", workId)
      .where("format", "=", format)
      .execute();
    const target = targetId ? targets.find((t) => t.id === targetId) : null;
    if (!manual && (!targetId || !(await this.wantedTarget(resourceRef, format, targetId))))
      return null;
    if (
      targetId &&
      (!target ||
        target.edition_id !== (edition?.id ?? null) ||
        ![0, 1].includes(target.monitored) ||
        !["required", "optional"].includes(target.requirement))
    )
      return null;
    // No configured format is the deliberate ad hoc path. A configured target requires an exact ID.
    if (!targetId && (!manual || targets.length)) return null;
    const qualityProfileId = target?.quality_profile_id ?? null;
    if (
      qualityProfileId !== null &&
      (!/^[A-Za-z0-9_-]{1,200}$/.test(qualityProfileId) ||
        !(await this.db
          .selectFrom("quality_profiles")
          .select("id")
          .where("id", "=", qualityProfileId)
          .executeTakeFirst()))
    )
      return null;
    return {
      targetId,
      qualityProfileId,
      snapshot: JSON.stringify({
        parent,
        edition: edition
          ? {
              id: edition.id,
              workId: edition.work_identity_id,
              kind: edition.kind,
              isbn: edition.isbn,
              monitored: edition.monitored,
            }
          : null,
        target: target
          ? {
              id: target.id,
              editionId: target.edition_id,
              format: target.format,
              requirement: target.requirement,
              monitored: target.monitored,
              qualityProfileId,
            }
          : null,
      }),
    };
  }

  /** Read-only current intent; a cached wanted state cannot override live format evidence. */
  private eligibleWanted() {
    return this.db
      .selectFrom("book_format_targets")
      .innerJoin("works", "works.identity_id", "book_format_targets.work_identity_id")
      .innerJoin("authors", "authors.identity_id", "works.author_identity_id")
      .innerJoin("media_identities as work_identity", "work_identity.id", "works.identity_id")
      .innerJoin("media_identities as author_identity", "author_identity.id", "authors.identity_id")
      .leftJoin("book_editions", "book_editions.id", "book_format_targets.edition_id")
      .select([
        "book_format_targets.id as target_id",
        "book_format_targets.work_identity_id as work_identity_id",
        "book_format_targets.edition_id as edition_id",
        "book_format_targets.quality_profile_id as quality_profile_id",
        "book_format_targets.format as format",
        "book_format_targets.requirement as requirement",
        "works.title as work_title",
        "authors.name as author_name",
        "book_editions.isbn as isbn",
      ])
      .where("book_format_targets.state", "=", "wanted")
      .where("book_format_targets.monitored", "=", 1)
      .where("works.monitored", "=", 1)
      .where("authors.monitored", "=", 1)
      .where("work_identity.kind", "=", "work")
      .where("author_identity.kind", "=", "author")
      .where(sql<string>`lower(book_format_targets.format)`, "in", SUPPORTED_FORMATS)
      .where((eb) =>
        eb.or([
          eb("book_format_targets.edition_id", "is", null),
          eb.and([
            eb(eb.ref("book_editions.work_identity_id"), "=", eb.ref("works.identity_id")),
            eb("book_editions.kind", "=", "ebook"),
            eb("book_editions.monitored", "=", 1),
          ]),
        ])
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("edition_format_assets as wanted_asset")
              .innerJoin(
                "book_editions as asset_edition",
                "asset_edition.id",
                "wanted_asset.edition_id"
              )
              .innerJoin("file_assets as live_asset", "live_asset.id", "wanted_asset.file_asset_id")
              .select("wanted_asset.file_asset_id")
              .whereRef("asset_edition.work_identity_id", "=", "works.identity_id")
              .where(sql<boolean>`lower(wanted_asset.format) = lower(book_format_targets.format)`)
              .where("live_asset.missing_since", "is", null)
              .where((assetEb) =>
                assetEb.or([
                  assetEb("book_format_targets.edition_id", "is", null),
                  assetEb(
                    assetEb.ref("wanted_asset.edition_id"),
                    "=",
                    assetEb.ref("book_format_targets.edition_id")
                  ),
                ])
              )
          )
        )
      );
  }

  /** User-facing title order; Hunt uses target-ID pagination rather than this capped projection. */
  async wanted(limit = 500): Promise<WantedBookFormat[]> {
    const rows = await this.eligibleWanted().orderBy("works.title").limit(limit).execute();
    return rows.map(wantedFormat);
  }

  async wantedPage(
    afterId: string | null,
    limit: number
  ): Promise<(WantedBookFormat & { targetId: string })[]> {
    let query = this.eligibleWanted();
    if (afterId !== null) query = query.where("book_format_targets.id", ">", afterId);
    const rows = await query
      .orderBy("book_format_targets.id")
      .limit(Math.max(1, Math.min(limit, 200)))
      .execute();
    return rows.map((row) => ({ ...wantedFormat(row), targetId: row.target_id }));
  }

  /** Exact pin/format binding; legacy intents may omit ID but cannot inherit another pin. */
  async wantedTargetId(
    resourceRef: string,
    format: string,
    targetId?: string | null
  ): Promise<string | null> {
    let query = this.eligibleWanted().where(
      sql<string>`lower(book_format_targets.format)`,
      "=",
      format.toLowerCase()
    );
    if (targetId != null) query = query.where("book_format_targets.id", "=", targetId);
    if (resourceRef.startsWith("book-edition:")) {
      query = query.where(
        "book_format_targets.edition_id",
        "=",
        resourceRef.slice("book-edition:".length)
      );
    } else if (resourceRef.startsWith("book-work:")) {
      query = query
        .where("book_format_targets.work_identity_id", "=", resourceRef.slice("book-work:".length))
        .where("book_format_targets.edition_id", "is", null);
    } else return null;
    return (await query.executeTakeFirst())?.target_id ?? null;
  }
  async wantedTarget(
    resourceRef: string,
    format: string,
    targetId?: string | null
  ): Promise<boolean> {
    return (await this.wantedTargetId(resourceRef, format, targetId)) !== null;
  }
}

/**
 * The durable acquisition target for a book. The FORMAT is deliberately NOT encoded here — it
 * travels as the representation tag, the same mechanism movies/series use for their quality slots,
 * so one code path carries "which representation of this thing am I acquiring" for every domain.
 */
export function bookResourceRef(workIdentityId: string, editionId: string | null): string {
  return editionId ? `book-edition:${editionId}` : `book-work:${workIdentityId}`;
}

function wantedFormat(row: {
  work_identity_id: string;
  work_title: string;
  author_name: string;
  edition_id: string | null;
  quality_profile_id: string | null;
  isbn: string | null;
  format: string;
  requirement: "required" | "optional";
}): WantedBookFormat {
  return {
    workIdentityId: row.work_identity_id,
    workTitle: row.work_title,
    authorName: row.author_name,
    editionId: row.edition_id,
    qualityProfileId: row.quality_profile_id,
    isbn: row.isbn,
    format: row.format.toLowerCase() as DesiredFormat,
    requirement: row.requirement,
    resourceRef: bookResourceRef(row.work_identity_id, row.edition_id),
  };
}
