import { randomUUID } from "node:crypto";
import type { Db } from "@mediarr/database";
import { isPostgresDb, sql, nowIso } from "@mediarr/database";
import { withAuthorMetadataWrite } from "./author-metadata-write.js";
import { withArtistNameEvidenceWrite } from "./artist-metadata-write.js";
import { albumDateCandidateFields, type AlbumDateChanges } from "@mediarr/contracts";
import {
  validateLibraryMetadataValue,
  withLibraryMetadataWrite,
  readAlbumMetadataCanonical,
  readAlbumMetadataReadiness,
  LibraryMetadataError,
} from "./library-metadata-write.js";

export interface ResolvedField<T = unknown> {
  field: string;
  value: T;
  sourceProvider: string;
  sourceId: string | null;
  fetchedAt: string;
  confidence: number;
  locked: boolean;
  stale: boolean;
}

export interface FieldCandidate<T = unknown> {
  value: T;
  sourceProvider: string;
  fetchedAt: string;
  confidence: number;
}

export const MANUAL_PROVIDER = "manual";

interface MetadataFieldSource {
  provider: string;
  sourceId?: string;
  confidence?: number;
  /** Preserved receipt time for a provider result reviewed before application. */
  fetchedAt?: string;
}

function validateFetchedAt(value: string): string {
  if (typeof value !== "string" || value.length > 64 || !Number.isFinite(Date.parse(value)))
    throw new LibraryMetadataError("Invalid metadata receipt time");
  return value;
}

/**
 * Field-level metadata provenance. Rules:
 * - a provider write on a manually locked field is recorded as a CANDIDATE, never applied;
 * - a manual write always applies and locks the field;
 * - unlocking does not itself change the value — the next provider write does.
 */
export class MetadataRepository {
  constructor(private readonly db: Db) {}

  async setField(
    identityId: string,
    field: string,
    value: unknown,
    source: MetadataFieldSource
  ): Promise<{ applied: boolean }> {
    if (field === "bookWorkSeries")
      throw new LibraryMetadataError("Use the reviewed Book series editor for this authority", 409);
    if (source.fetchedAt !== undefined) validateFetchedAt(source.fetchedAt);
    if (field === "firstReleaseDate" || field === "year") {
      const temporal = await withLibraryMetadataWrite(this.db, identityId, async (trx, domain) => {
        if (domain !== "album") return null;
        const outcomes = await new MetadataRepository(trx).setAlbumDateFields(
          identityId,
          { [field]: value } as AlbumDateChanges,
          source
        );
        return outcomes[field] ?? { applied: false };
      });
      if (temporal !== null) return temporal;
    }
    if (field === "name")
      return withArtistNameEvidenceWrite(this.db, identityId, (trx) =>
        withAuthorMetadataWrite(trx, identityId, (admitted) =>
          new MetadataRepository(admitted).#setField(identityId, field, value, source)
        )
      );
    if (field === "sortName")
      return withAuthorMetadataWrite(this.db, identityId, (trx) =>
        new MetadataRepository(trx).#setField(identityId, field, value, source)
      );
    if (field === "title" || field === "year" || field === "firstPublishedYear") {
      return withLibraryMetadataWrite(this.db, identityId, async (trx, domain) => {
        if (domain === "album" && field !== "firstPublishedYear") {
          const metadata = new MetadataRepository(trx);
          const current = await metadata.getAlbumField(identityId, field);
          if (source.provider !== MANUAL_PROVIDER && current?.locked) {
            await metadata.recordCandidate(
              identityId,
              field,
              value,
              source.provider,
              source.confidence,
              source.fetchedAt
            );
            return { applied: false };
          }
          const accepted = validateLibraryMetadataValue(field, value);
          if (typeof accepted === "string" && /[\u0000-\u001f\u007f-\u009f]/.test(accepted))
            throw new LibraryMetadataError("Album title contains invalid characters");
          const canonical = await readAlbumMetadataCanonical(trx, identityId);
          if (canonical[field] !== accepted) {
            const readiness = await readAlbumMetadataReadiness(trx, identityId);
            if (!readiness.canChange) {
              if (source.provider === MANUAL_PROVIDER)
                throw new LibraryMetadataError(readiness.reason!, 409);
              await metadata.recordCandidate(
                identityId,
                field,
                accepted,
                source.provider,
                source.confidence,
                source.fetchedAt
              );
              return { applied: false };
            }
          }
          const result = await metadata.#setField(identityId, field, accepted, source);
          if (result.applied)
            await trx
              .updateTable("album_groups")
              .set(
                field === "title"
                  ? { title: accepted as string }
                  : { release_year: accepted as number | null }
              )
              .where("identity_id", "=", identityId)
              .execute();
          return result;
        }
        // A rejected refresh remains conflict evidence even if its value is malformed. It must
        // never project, and the current manual lock is still tested atomically by the upsert.
        if (
          domain &&
          source.provider !== MANUAL_PROVIDER &&
          (await new MetadataRepository(trx).getField(identityId, field))?.locked
        ) {
          return new MetadataRepository(trx).#setField(identityId, field, value, source);
        }
        const canonicalVideo = domain === "movie" || domain === "series";
        const canonicalWork =
          domain === "book" && source.provider === MANUAL_PROVIDER && field !== "year";
        const accepted =
          (canonicalVideo && field !== "firstPublishedYear") || canonicalWork
            ? validateLibraryMetadataValue(
                field === "firstPublishedYear" ? "year" : (field as "title" | "year"),
                value
              )
            : value;
        const result = await new MetadataRepository(trx).#setField(
          identityId,
          field,
          accepted,
          source
        );
        // Work projection is owned by saveLibraryMetadata's reviewed transaction. Generic
        // evidence/manual-field APIs cannot change Work authority without its content CAS.
        if (result.applied && canonicalVideo && field !== "firstPublishedYear") {
          const table = domain === "movie" ? "movies" : "series";
          const patch =
            field === "title"
              ? {
                  title: accepted as string,
                  sort_title: (accepted as string).toLowerCase(),
                  updated_at: nowIso(),
                }
              : { year: accepted as number | null, updated_at: nowIso() };
          await trx.updateTable(table).set(patch).where("identity_id", "=", identityId).execute();
        }
        return result;
      });
    }
    return this.#setField(identityId, field, value, source);
  }

  /** Year and precise group date share one canonical coherence decision and writer admission. */
  async setAlbumDateFields(
    identityId: string,
    changes: AlbumDateChanges,
    source: MetadataFieldSource
  ) {
    if (source.fetchedAt !== undefined) validateFetchedAt(source.fetchedAt);
    if (source.provider !== MANUAL_PROVIDER && changes.firstReleaseDate === null)
      changes = { ...(changes.year !== undefined ? { year: changes.year } : {}) };
    return withLibraryMetadataWrite(this.db, identityId, async (trx, domain) => {
      if (domain !== "album") throw new LibraryMetadataError("Album not found", 404);
      const metadata = new MetadataRepository(trx);
      const canonical = await readAlbumMetadataCanonical(trx, identityId);
      const fields = (["year", "firstReleaseDate"] as const).filter(
        (field) => changes[field] !== undefined
      );
      const provenance = {
        year: await metadata.getAlbumField(identityId, "year"),
        firstReleaseDate: await metadata.getAlbumField(identityId, "firstReleaseDate"),
      };
      for (const field of fields) {
        // Malformed locked provider values remain candidate evidence, never canonical authority.
        if (source.provider === MANUAL_PROVIDER || !provenance[field]?.locked)
          validateLibraryMetadataValue(field, changes[field]);
      }
      const manual = source.provider === MANUAL_PROVIDER;
      const held = manual
        ? []
        : albumDateCandidateFields(
            {
              ...canonical,
              yearLocked: provenance.year?.locked ?? false,
              dateLocked: provenance.firstReleaseDate?.locked ?? false,
            },
            changes
          );
      const year =
        changes.year !== undefined && !held.includes("year") ? changes.year : canonical.year;
      const date =
        changes.firstReleaseDate !== undefined && !held.includes("firstReleaseDate")
          ? changes.firstReleaseDate
          : canonical.firstReleaseDate;
      if (date !== null && Number(date.slice(0, 4)) !== year)
        throw new LibraryMetadataError(
          "Review a consistent first release date and year together",
          409
        );
      const changed = fields.some(
        (field) => !held.includes(field) && changes[field] !== canonical[field]
      );
      const readiness = changed ? await readAlbumMetadataReadiness(trx, identityId) : null;
      if (manual && readiness && !readiness.canChange)
        throw new LibraryMetadataError(readiness.reason!, 409);
      const outcomes: Partial<Record<"year" | "firstReleaseDate", { applied: boolean }>> = {};
      for (const field of fields) {
        if (held.includes(field) || (readiness && !readiness.canChange)) {
          await metadata.recordCandidate(
            identityId,
            field,
            changes[field],
            source.provider,
            source.confidence,
            source.fetchedAt
          );
          outcomes[field] = { applied: false };
        } else {
          outcomes[field] = await metadata.#setField(identityId, field, changes[field], source);
        }
      }
      if (outcomes.year?.applied || outcomes.firstReleaseDate?.applied)
        await trx
          .updateTable("album_groups")
          .set({
            ...(outcomes.year?.applied ? { release_year: year } : {}),
            ...(outcomes.firstReleaseDate?.applied ? { first_release_date: date } : {}),
          })
          .where("identity_id", "=", identityId)
          .execute();
      return outcomes;
    });
  }

  async #setField(
    identityId: string,
    field: string,
    value: unknown,
    source: MetadataFieldSource
  ): Promise<{ applied: boolean }> {
    const now = nowIso();
    const isManual = source.provider === MANUAL_PROVIDER;
    const fetchedAt = isManual ? now : (source.fetchedAt ?? now);
    const encoded = JSON.stringify(value);
    const confidence = source.confidence ?? (isManual ? 1 : 0.8);

    const row = {
      identity_id: identityId,
      field,
      value: encoded,
      source_provider: source.provider,
      source_id: source.sourceId ?? null,
      fetched_at: fetchedAt,
      confidence,
      locked: isManual ? 1 : 0,
      locked_at: isManual ? now : null,
      stale: 0,
    };
    // Test the current lock in the same statement as the write; a prior read can race manual edits.
    const applied = await this.db
      .insertInto("metadata_fields")
      .values(row)
      .onConflict((oc) => {
        const update = oc.columns(["identity_id", "field"]).doUpdateSet(row);
        return isManual ? update : update.where("metadata_fields.locked", "=", 0);
      })
      .returning("identity_id")
      .executeTakeFirst();
    if (!applied) {
      await this.#recordCandidate(
        identityId,
        field,
        encoded,
        source.provider,
        confidence,
        fetchedAt
      );
      return { applied: false };
    }
    return { applied: true };
  }

  async #recordCandidate(
    identityId: string,
    field: string,
    encoded: string,
    provider: string,
    confidence: number,
    now: string
  ): Promise<void> {
    await this.db
      .insertInto("metadata_field_candidates")
      .values({
        id: randomUUID(),
        identity_id: identityId,
        field,
        value: encoded,
        source_provider: provider,
        fetched_at: now,
        confidence,
      })
      .onConflict((oc) =>
        oc
          .columns(["identity_id", "field", "source_provider"])
          .doUpdateSet({ value: encoded, fetched_at: now, confidence })
      )
      .execute();
  }

  /** Records a non-winning provider value as a visible conflict candidate (never applied). */
  async recordCandidate(
    identityId: string,
    field: string,
    value: unknown,
    provider: string,
    confidence = 0.5,
    fetchedAt = nowIso()
  ): Promise<void> {
    await this.#recordCandidate(
      identityId,
      field,
      JSON.stringify(value),
      provider,
      confidence,
      validateFetchedAt(fetchedAt)
    );
  }

  async unlockField(identityId: string, field: string): Promise<void> {
    if (field === "bookWorkSeries")
      throw new LibraryMetadataError("Use the reviewed Book series editor for this authority", 409);
    if (field === "name") {
      await withArtistNameEvidenceWrite(this.db, identityId, (trx) =>
        withAuthorMetadataWrite(trx, identityId, (admitted) =>
          new MetadataRepository(admitted).#unlockField(identityId, field)
        )
      );
      return;
    }
    if (field === "sortName") {
      await withAuthorMetadataWrite(this.db, identityId, (trx) =>
        new MetadataRepository(trx).#unlockField(identityId, field)
      );
      return;
    }
    if (field === "title" || field === "year" || field === "firstPublishedYear") {
      await withLibraryMetadataWrite(this.db, identityId, async (trx) => {
        await new MetadataRepository(trx).#unlockField(identityId, field);
      });
      return;
    }
    await this.#unlockField(identityId, field);
  }

  async #unlockField(identityId: string, field: string): Promise<void> {
    await this.db
      .updateTable("metadata_fields")
      .set({ locked: 0, locked_at: null })
      .where("identity_id", "=", identityId)
      .where("field", "=", field)
      .execute();
  }

  async getField<T = unknown>(identityId: string, field: string): Promise<ResolvedField<T> | null> {
    const row = await this.db
      .selectFrom("metadata_fields")
      .selectAll()
      .where("identity_id", "=", identityId)
      .where("field", "=", field)
      .executeTakeFirst();
    if (!row) return null;
    return {
      field: row.field,
      value: JSON.parse(row.value) as T,
      sourceProvider: row.source_provider,
      sourceId: row.source_id,
      fetchedAt: row.fetched_at,
      confidence: row.confidence,
      locked: row.locked === 1,
      stale: row.stale === 1,
    };
  }

  /** Album reviews reject oversized provenance before driver hydration, without changing legacy readers. */
  async getAlbumField(
    identityId: string,
    field: "title" | "year" | "firstReleaseDate"
  ): Promise<ResolvedField<string | number | null> | null> {
    const bytes = (column: string) =>
      isPostgresDb(this.db)
        ? sql<number>`octet_length(${sql.ref(column)})`
        : sql<number>`length(cast(${sql.ref(column)} as blob))`;
    const bounded = (column: string, max: number) =>
      sql<
        string | null
      >`case when ${bytes(column)} <= ${max} then ${sql.ref(column)} else null end`;
    const row = await this.db
      .selectFrom("metadata_fields")
      .select(["confidence", "locked", "stale"])
      .select([
        bounded("value", 8192).as("value"),
        bounded("source_provider", 256).as("source_provider"),
        bounded("source_id", 1024).as("source_id"),
        bounded("fetched_at", 64).as("fetched_at"),
        bounded("locked_at", 64).as("locked_at"),
        sql<number>`case when source_id is null or ${bytes("source_id")} <= 1024 then 1 else 0 end`.as(
          "source_bounded"
        ),
        sql<number>`case when locked_at is null or ${bytes("locked_at")} <= 64 then 1 else 0 end`.as(
          "lock_bounded"
        ),
      ])
      .where("identity_id", "=", identityId)
      .where("field", "=", field)
      .executeTakeFirst();
    if (!row) return null;
    const validText = (text: string | null) =>
      text !== null && !!text.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(text);
    if (
      row.value === null ||
      !validText(row.source_provider) ||
      !validText(row.fetched_at) ||
      !Number.isFinite(Date.parse(row.fetched_at!)) ||
      row.source_bounded !== 1 ||
      row.lock_bounded !== 1 ||
      (row.source_id !== null && !validText(row.source_id)) ||
      (row.locked_at !== null && !Number.isFinite(Date.parse(row.locked_at))) ||
      !Number.isFinite(row.confidence) ||
      row.confidence < 0 ||
      row.confidence > 1 ||
      ![0, 1].includes(row.locked) ||
      ![0, 1].includes(row.stale)
    )
      throw new LibraryMetadataError(
        "Album metadata provenance is invalid or exceeds the review limit",
        409
      );
    let value: unknown;
    try {
      value = JSON.parse(row.value);
    } catch {
      throw new LibraryMetadataError("Album metadata value is invalid", 409);
    }
    try {
      validateLibraryMetadataValue(field, value);
    } catch {
      throw new LibraryMetadataError("Album metadata value is invalid", 409);
    }
    if (typeof value === "string" && !validText(value))
      throw new LibraryMetadataError("Album metadata value is invalid", 409);
    return {
      field,
      value: value as string | number | null,
      sourceProvider: row.source_provider!,
      sourceId: row.source_id,
      fetchedAt: row.fetched_at!,
      confidence: row.confidence,
      locked: row.locked === 1,
      stale: row.stale === 1,
    };
  }

  async getCandidates<T = unknown>(
    identityId: string,
    field: string
  ): Promise<FieldCandidate<T>[]> {
    const rows = await this.db
      .selectFrom("metadata_field_candidates")
      .selectAll()
      .where("identity_id", "=", identityId)
      .where("field", "=", field)
      .execute();
    return rows.map((r) => ({
      value: JSON.parse(r.value) as T,
      sourceProvider: r.source_provider,
      fetchedAt: r.fetched_at,
      confidence: r.confidence,
    }));
  }

  async markStale(identityId: string): Promise<void> {
    await withLibraryMetadataWrite(this.db, identityId, async (trx) => {
      await trx
        .updateTable("metadata_fields")
        .set({ stale: 1 })
        .where("identity_id", "=", identityId)
        .where("field", "!=", "bookWorkSeries")
        .execute();
    });
  }
}
