import { randomUUID } from "node:crypto";
import type { Db, AudiobookRepresentationStatus, AudiobookPartStatus } from "@mediarr/database";
import { isPostgresDb, lockQualityProfileReferences, nowIso, sql } from "@mediarr/database";
import {
  audiobookNarratorSetKey,
  MAX_AUDIOBOOK_IDENTITY_NARRATORS,
  MAX_AUDIOBOOK_NARRATOR_BYTES,
  MAX_AUDIOBOOK_NARRATOR_EVIDENCE_BYTES,
  MAX_AUDIOBOOK_IDENTITY_SIBLINGS,
  MAX_AUDIOBOOK_IDENTITY_SCAN_BYTES,
} from "@mediarr/contracts";
import {
  IdentityRepository,
  checkBookIsbnAvailability,
  withBookIsbnAdmission,
} from "@mediarr/domain";
import { aliasesFromIdentifiers, type AudiobookIdentifier } from "./identity.js";
import type { ChapterRecord } from "./chapters.js";

/**
 * Audiobook repository on the identity graph. Author → Work → Audiobook Edition → Representation →
 * Part, with narrators and chapters. The EDITION is a Mediarr identity so ISBN/ASIN/provider ids are
 * aliases (evidence), never the primary key; multiple audiobook editions of one Work (narrator /
 * language / abridged variants) coexist. Edition ≠ Representation: a multi-file MP3 and a derived M4B
 * of the same narration are two representations of ONE edition.
 */

export interface CreateEditionInput {
  workIdentityId: string;
  subtitle?: string | null;
  language?: string | null;
  abridged?: boolean | null;
  publisher?: string | null;
  publicationDate?: string | null;
  isbn?: string | null;
  narrators?: string[];
  expectedPartCount?: number | null;
  totalDurationSeconds?: number | null;
  qualityProfileId?: string | null;
  identifiers?: AudiobookIdentifier[];
}

export interface EditionAggregate {
  identityId: string;
  workIdentityId: string;
  /** the work's title — an edition is always shown by its book, never by its id */
  title: string;
  author: string | null;
  seriesName: string | null;
  seriesPosition: number | null;
  subtitle: string | null;
  language: string | null;
  abridged: number | null;
  publisher: string | null;
  publicationDate: string | null;
  isbn: string | null;
  totalDurationSeconds: number | null;
  expectedPartCount: number | null;
  monitored: boolean;
  manualLocks: string[];
  narrators: string[];
  representations: {
    id: string;
    kind: string;
    container: string | null;
    quality: string | null;
    source: string;
    status: AudiobookRepresentationStatus;
    isDefault: boolean;
    totalDurationSeconds: number | null;
    partCount: number;
    provenance: unknown;
    parts: {
      id: string;
      disc: number | null;
      part: number;
      fileAssetId: string | null;
      title: string | null;
      durationSeconds: number | null;
      status: AudiobookPartStatus;
    }[];
  }[];
  chapters: ChapterRecord[];
}

/** Matching names are evidence for reuse, never authority to choose between identities. */
export class AudiobookAuthorConflictError extends Error {
  constructor() {
    super("Author identity is ambiguous or unavailable. Review its identity before adding again.");
    this.name = "AudiobookAuthorConflictError";
  }
}

export class AudiobookEditionIdentityError extends Error {
  constructor(
    message = "Edition identity evidence is unavailable or exceeds its safe limit; refresh and review.",
    readonly statusCode: 400 | 404 | 409 = 409,
    readonly reason?: "duplicate-edition" | "import-recovery-pending"
  ) {
    super(message);
    this.name = "AudiobookEditionIdentityError";
  }
}
export const isAudiobookIdentityContention = (error: unknown) =>
  !!error &&
  typeof error === "object" &&
  "code" in error &&
  ["SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT", "40001", "40P01"].includes(String(error.code));
const identityBytes = (db: Db, column: string) =>
  isPostgresDb(db)
    ? sql<number>`octet_length(coalesce(${sql.ref(column)}, ''))`
    : sql<number>`length(cast(coalesce(${sql.ref(column)}, '') as blob))`;
const identityUuid = (v: unknown): v is string =>
  typeof v === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);

const MAX_DURATION_SECONDS = 2_147_483_647;

/** Audio duration columns use PostgreSQL INTEGER seconds; keep source recipes precise elsewhere. */
export function persistedAudiobookDurationSeconds(value: number | null): number | null {
  if (value === null) return null;
  if (!Number.isFinite(value) || value < 0)
    throw new RangeError("Audiobook duration must be a finite non-negative number");
  const rounded = Math.round(value);
  if (rounded > MAX_DURATION_SECONDS)
    throw new RangeError("Audiobook duration exceeds the database INTEGER range");
  return rounded;
}

export class AudiobookRepository {
  readonly #identities: IdentityRepository;
  constructor(private readonly db: Db) {
    this.#identities = new IdentityRepository(db);
  }

  // -- author / work (shared with books) -------------------------------------

  async findOrCreateAuthor(input: { name: string; sortName?: string }): Promise<string> {
    const normalizedName = input.name.trim().toLowerCase();
    const matches = await this.db
      .selectFrom("authors")
      .leftJoin("media_identities", "media_identities.id", "authors.identity_id")
      .select(["authors.identity_id as id", "media_identities.kind as kind"])
      .where((eb) =>
        eb.or([
          eb(sql<string>`lower(trim(authors.name))`, "=", normalizedName),
          eb(sql<string>`lower(trim(authors.sort_name))`, "=", normalizedName),
        ])
      )
      .execute();
    const holders = [...new Map(matches.map((author) => [author.id, author])).values()];
    if (holders.length > 1 || (holders.length === 1 && holders[0]?.kind !== "author")) {
      throw new AudiobookAuthorConflictError();
    }
    if (holders[0]) return holders[0].id;
    const id = await this.#identities.create("author");
    await this.db
      .insertInto("authors")
      .values({
        identity_id: id,
        name: input.name,
        sort_name: input.sortName ?? input.name.toLowerCase(),
        monitored: 1,
        added_at: nowIso(),
      })
      .execute();
    return id;
  }

  async findOrCreateWork(
    authorIdentityId: string,
    input: {
      title: string;
      seriesName?: string | null;
      seriesPosition?: number | null;
      firstPublishedYear?: number | null;
    }
  ): Promise<string> {
    const existing = await this.db
      .selectFrom("works")
      .select("identity_id")
      .where("author_identity_id", "=", authorIdentityId)
      .where("title", "=", input.title)
      .executeTakeFirst();
    if (existing) return existing.identity_id;
    const id = await this.#identities.create("work");
    await this.db
      .insertInto("works")
      .values({
        identity_id: id,
        author_identity_id: authorIdentityId,
        title: input.title,
        series_name: input.seriesName ?? null,
        series_position: input.seriesPosition ?? null,
        first_published_year: input.firstPublishedYear ?? null,
        monitored: 1,
      })
      .execute();
    return id;
  }

  async getWork(workIdentityId: string) {
    return this.db
      .selectFrom("works")
      .selectAll()
      .where("identity_id", "=", workIdentityId)
      .executeTakeFirst();
  }

  async getAuthor(authorIdentityId: string) {
    return this.db
      .selectFrom("authors")
      .selectAll()
      .where("identity_id", "=", authorIdentityId)
      .executeTakeFirst();
  }

  // -- edition ---------------------------------------------------------------

  async createEdition(input: CreateEditionInput): Promise<string> {
    if (!this.db.isTransaction)
      return this.db
        .transaction()
        .execute((trx) => new AudiobookRepository(trx).createEdition(input));
    await checkBookIsbnAvailability(this.db, input.isbn ?? null);
    await lockQualityProfileReferences(this.db, [input.qualityProfileId]);
    const identityId = await this.#identities.create("audiobook-edition");
    return withBookIsbnAdmission(
      this.db,
      {
        owner: { kind: "audiobook-edition", id: identityId },
        isbn: input.isbn ?? null,
        operation: "create",
      },
      async () => {
        const now = nowIso();
        await this.db
          .insertInto("audiobook_editions")
          .values({
            identity_id: identityId,
            work_identity_id: input.workIdentityId,
            subtitle: input.subtitle ?? null,
            language: input.language ?? null,
            abridged: input.abridged == null ? null : input.abridged ? 1 : 0,
            publisher: input.publisher ?? null,
            publication_date: input.publicationDate ?? null,
            isbn: input.isbn ?? null,
            total_duration_seconds: input.totalDurationSeconds ?? null,
            expected_part_count: input.expectedPartCount ?? null,
            quality_profile_id: input.qualityProfileId ?? null,
            monitored: 1,
            manual_locks: "[]",
            created_at: now,
            updated_at: now,
          })
          .execute();
        if (input.narrators?.length) await this.setNarrators(identityId, input.narrators);
        if (input.isbn)
          await this.#identities.setExternalAlias(identityId, {
            provider: "manual",
            namespace: "isbn",
            value: input.isbn,
          });
        if (input.identifiers?.length) await this.addIdentifiers(identityId, input.identifiers);
        return identityId;
      }
    );
  }

  async addIdentifiers(
    editionIdentityId: string,
    identifiers: AudiobookIdentifier[]
  ): Promise<void> {
    for (const alias of aliasesFromIdentifiers(identifiers)) {
      await this.#identities.setExternalAlias(editionIdentityId, alias);
    }
  }

  /** Resolve an existing edition by any provider id/ISBN/ASIN alias (evidence → Mediarr identity). */
  async findEditionByIdentifier(namespace: string, value: string): Promise<string | null> {
    const row = await this.db
      .selectFrom("external_aliases")
      .select("identity_id")
      .where("namespace", "=", namespace)
      .where("value", "=", value)
      .executeTakeFirst();
    return row?.identity_id ?? null;
  }

  async setNarrators(editionIdentityId: string, names: string[]): Promise<void> {
    await this.db
      .deleteFrom("audiobook_narrators")
      .where("edition_identity_id", "=", editionIdentityId)
      .execute();
    let pos = 0;
    for (const name of names) {
      await this.db
        .insertInto("audiobook_narrators")
        .values({
          edition_identity_id: editionIdentityId,
          position: pos,
          name,
          sort_name: name.toLowerCase(),
        })
        .execute();
      pos += 1;
    }
  }

  async listNarrators(editionIdentityId: string): Promise<string[]> {
    const rows = await this.db
      .selectFrom("audiobook_narrators")
      .select(["name"])
      .where("edition_identity_id", "=", editionIdentityId)
      .orderBy("position")
      .execute();
    return rows.map((r) => r.name);
  }

  /** Sizing is not admission: repeat every bound in the SQL statement that hydrates raw credits. */
  async identityNarratorRows(
    editionIdentityId: string,
    budget = { remainingBytes: MAX_AUDIOBOOK_NARRATOR_EVIDENCE_BYTES }
  ) {
    const nameBytes = identityBytes(this.db, "name"),
      sortBytes = identityBytes(this.db, "sort_name");
    const sizing = () =>
      this.db
        .selectFrom("audiobook_narrators")
        .select([
          sql<number>`count(*)`.as("count"),
          sql<number>`coalesce(sum(${nameBytes} + ${sortBytes}), 0)`.as("bytes"),
          sql<number>`coalesce(max(case when ${nameBytes} <= ${MAX_AUDIOBOOK_NARRATOR_BYTES} and ${sortBytes} <= ${MAX_AUDIOBOOK_NARRATOR_BYTES} then 0 else 1 end), 0)`.as(
            "invalid"
          ),
        ])
        .where("edition_identity_id", "=", editionIdentityId);
    const size = await sizing().executeTakeFirstOrThrow();
    const limit = Math.min(MAX_AUDIOBOOK_NARRATOR_EVIDENCE_BYTES, budget.remainingBytes);
    if (
      Number(size.count) > MAX_AUDIOBOOK_IDENTITY_NARRATORS ||
      Number(size.bytes) > limit ||
      Number(size.invalid) !== 0
    )
      throw new AudiobookEditionIdentityError();
    const rows = await this.db
      .with("identity_narrator_admission", () => sizing())
      .selectFrom("audiobook_narrators as n")
      .crossJoin("identity_narrator_admission as admission")
      .select([
        "n.position",
        sql<
          string | null
        >`case when admission.count = ${Number(size.count)} and admission.count <= ${MAX_AUDIOBOOK_IDENTITY_NARRATORS} and admission.bytes = ${Number(size.bytes)} and admission.bytes <= ${limit} and admission.invalid = 0 then n.name else null end`.as(
          "name"
        ),
        sql<
          string | null
        >`case when admission.count = ${Number(size.count)} and admission.count <= ${MAX_AUDIOBOOK_IDENTITY_NARRATORS} and admission.bytes = ${Number(size.bytes)} and admission.bytes <= ${limit} and admission.invalid = 0 then n.sort_name else null end`.as(
          "sortName"
        ),
      ])
      .where("n.edition_identity_id", "=", editionIdentityId)
      .orderBy("n.position")
      .limit(MAX_AUDIOBOOK_IDENTITY_NARRATORS + 1)
      .execute();
    if (
      rows.length !== Number(size.count) ||
      rows.some((r) => r.name === null || r.sortName === null || !Number.isSafeInteger(r.position))
    )
      throw new AudiobookEditionIdentityError();
    budget.remainingBytes -= Number(size.bytes);
    return rows.map((r) => ({ position: r.position, name: r.name!, sortName: r.sortName! }));
  }

  async getEditionRow(editionIdentityId: string) {
    return this.db
      .selectFrom("audiobook_editions")
      .selectAll()
      .where("identity_id", "=", editionIdentityId)
      .executeTakeFirst();
  }

  async listEditionsForWork(workIdentityId: string) {
    return this.db
      .selectFrom("audiobook_editions")
      .selectAll()
      .where("work_identity_id", "=", workIdentityId)
      .execute();
  }

  /**
   * Duplicate-edition detection: an edition of the SAME work with the same narrator-set, language and
   * abridged state is a duplicate (different narrator/language/abridged is a legitimate new edition).
   */
  async findDuplicateEdition(
    input: {
      workIdentityId: string;
      narrators: string[];
      language?: string | null;
      abridged?: boolean | null;
    },
    excludeEditionId?: string
  ): Promise<string | null> {
    const budget = { remainingBytes: MAX_AUDIOBOOK_IDENTITY_SCAN_BYTES };
    const cell = identityBytes(this.db, "identity_id"),
      language = identityBytes(this.db, "language");
    const editions = await this.db
      .with("identity_sibling_admission", (qb) =>
        qb
          .selectFrom("audiobook_editions")
          .select([
            sql<number>`count(*)`.as("count"),
            sql<number>`coalesce(sum(${cell} + ${language}), 0)`.as("bytes"),
          ])
          .where("work_identity_id", "=", input.workIdentityId)
      )
      .selectFrom("audiobook_editions as e")
      .crossJoin("identity_sibling_admission as admission")
      .select([
        sql<
          string | null
        >`case when admission.count <= ${MAX_AUDIOBOOK_IDENTITY_SIBLINGS} and admission.bytes <= ${budget.remainingBytes} and ${identityBytes(this.db, "e.identity_id")} <= 36 then e.identity_id else null end`.as(
          "identity_id"
        ),
        sql<
          string | null
        >`case when admission.count <= ${MAX_AUDIOBOOK_IDENTITY_SIBLINGS} and admission.bytes <= ${budget.remainingBytes} and ${identityBytes(this.db, "e.language")} <= 8192 then e.language else null end`.as(
          "language"
        ),
        sql<number>`case when ${identityBytes(this.db, "e.language")} <= 8192 then 1 else 0 end`.as(
          "withinLimit"
        ),
        "e.abridged",
        "admission.bytes",
        "admission.count",
      ])
      .where("e.work_identity_id", "=", input.workIdentityId)
      .orderBy("e.identity_id")
      .limit(MAX_AUDIOBOOK_IDENTITY_SIBLINGS + 1)
      .execute();
    if (
      editions.length > MAX_AUDIOBOOK_IDENTITY_SIBLINGS ||
      editions.some(
        (e) =>
          !identityUuid(e.identity_id) ||
          e.withinLimit !== 1 ||
          ![null, 0, 1].includes(e.abridged) ||
          Number(e.count) !== editions.length
      )
    )
      throw new AudiobookEditionIdentityError();
    budget.remainingBytes -= Number(editions[0]?.bytes ?? 0);
    const targetNarr = audiobookNarratorSetKey(input.narrators);
    const targetAbridged = input.abridged == null ? null : input.abridged ? 1 : 0;
    const matches: string[] = [];
    for (const e of editions) {
      if (e.identity_id === excludeEditionId) continue;
      const narr = audiobookNarratorSetKey(
        (await this.identityNarratorRows(e.identity_id!, budget)).map((r) => r.name)
      );
      if (
        narr === targetNarr &&
        (e.language ?? null) === (input.language ?? null) &&
        e.abridged === targetAbridged
      )
        matches.push(e.identity_id!);
    }
    if (matches.length > 1)
      throw new AudiobookEditionIdentityError(
        "Several Editions share this identity; review duplicates before adding or editing.",
        409,
        "duplicate-edition"
      );
    return matches[0] ?? null;
  }

  async setManualLocks(editionIdentityId: string, locks: string[]): Promise<void> {
    await this.db
      .updateTable("audiobook_editions")
      .set({ manual_locks: JSON.stringify([...new Set(locks)]), updated_at: nowIso() })
      .where("identity_id", "=", editionIdentityId)
      .execute();
  }

  async getManualLocks(editionIdentityId: string): Promise<string[]> {
    const row = await this.getEditionRow(editionIdentityId);
    return row ? (JSON.parse(row.manual_locks) as string[]) : [];
  }

  // -- representations & parts -----------------------------------------------

  async createRepresentation(input: {
    editionIdentityId: string;
    kind: "multi-file" | "single-file";
    container?: string | null;
    quality?: string | null;
    source: "acquired" | "generated";
    isDefault?: boolean;
    provenance?: unknown;
  }): Promise<string> {
    const id = randomUUID();
    const now = nowIso();
    await this.db
      .insertInto("audiobook_representations")
      .values({
        id,
        edition_identity_id: input.editionIdentityId,
        kind: input.kind,
        container: input.container ?? null,
        quality: input.quality ?? null,
        source: input.source,
        total_duration_seconds: null,
        part_count: 0,
        is_default: input.isDefault ? 1 : 0,
        status: "wanted",
        provenance: input.provenance != null ? JSON.stringify(input.provenance) : null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    return id;
  }

  async setRepresentationStatus(
    representationId: string,
    status: AudiobookRepresentationStatus,
    patch: {
      totalDurationSeconds?: number | null;
      container?: string | null;
      partCount?: number;
      provenance?: unknown;
    } = {}
  ): Promise<void> {
    await this.db
      .updateTable("audiobook_representations")
      .set({
        status,
        ...(patch.totalDurationSeconds !== undefined
          ? { total_duration_seconds: patch.totalDurationSeconds }
          : {}),
        ...(patch.container !== undefined ? { container: patch.container } : {}),
        ...(patch.partCount !== undefined ? { part_count: patch.partCount } : {}),
        ...(patch.provenance !== undefined
          ? { provenance: patch.provenance != null ? JSON.stringify(patch.provenance) : null }
          : {}),
        updated_at: nowIso(),
      })
      .where("id", "=", representationId)
      .execute();
  }

  async getRepresentation(representationId: string) {
    return this.db
      .selectFrom("audiobook_representations")
      .selectAll()
      .where("id", "=", representationId)
      .executeTakeFirst();
  }

  async listRepresentations(editionIdentityId: string) {
    return this.db
      .selectFrom("audiobook_representations")
      .selectAll()
      .where("edition_identity_id", "=", editionIdentityId)
      .orderBy("created_at")
      .execute();
  }

  async addPart(input: {
    representationId: string;
    disc?: number | null;
    part: number;
    title?: string | null;
    durationSeconds?: number | null;
    status: AudiobookPartStatus;
    fileAssetId?: string | null;
  }): Promise<string> {
    const id = randomUUID();
    await this.db
      .insertInto("audiobook_parts")
      .values({
        id,
        representation_id: input.representationId,
        disc_number: input.disc ?? null,
        part_number: input.part,
        file_asset_id: input.fileAssetId ?? null,
        title: input.title ?? null,
        duration_seconds: input.durationSeconds ?? null,
        status: input.status,
      })
      .execute();
    return id;
  }

  async linkPartFile(partId: string, fileAssetId: string): Promise<void> {
    await this.db
      .updateTable("audiobook_parts")
      .set({ file_asset_id: fileAssetId, status: "present" })
      .where("id", "=", partId)
      .execute();
  }

  async listParts(representationId: string) {
    return this.db
      .selectFrom("audiobook_parts")
      .selectAll()
      .where("representation_id", "=", representationId)
      .orderBy("disc_number")
      .orderBy("part_number")
      .execute();
  }

  // -- chapters --------------------------------------------------------------

  async setChapters(editionIdentityId: string, chapters: ChapterRecord[]): Promise<void> {
    await this.db
      .deleteFrom("audiobook_chapters")
      .where("edition_identity_id", "=", editionIdentityId)
      .execute();
    for (const ch of chapters) {
      await this.db
        .insertInto("audiobook_chapters")
        .values({
          id: randomUUID(),
          edition_identity_id: editionIdentityId,
          idx: ch.idx,
          title: ch.title,
          start_seconds: ch.startSeconds,
          end_seconds: ch.endSeconds ?? null,
          source: ch.source,
          locked: ch.locked ? 1 : 0,
          provenance: ch.provenance ?? null,
        })
        .execute();
    }
  }

  async getChapters(editionIdentityId: string): Promise<ChapterRecord[]> {
    const rows = await this.db
      .selectFrom("audiobook_chapters")
      .selectAll()
      .where("edition_identity_id", "=", editionIdentityId)
      .orderBy("idx")
      .execute();
    return rows.map((r) => ({
      idx: r.idx,
      title: r.title,
      startSeconds: r.start_seconds,
      endSeconds: r.end_seconds,
      source: r.source,
      locked: r.locked === 1,
      provenance: r.provenance,
    }));
  }

  // -- aggregate -------------------------------------------------------------

  async getEdition(editionIdentityId: string): Promise<EditionAggregate | null> {
    const row = await this.getEditionRow(editionIdentityId);
    if (!row) return null;
    const reps = await this.listRepresentations(editionIdentityId);
    const representations = [];
    for (const rep of reps) {
      const parts = await this.listParts(rep.id);
      representations.push({
        id: rep.id,
        kind: rep.kind,
        container: rep.container,
        quality: rep.quality,
        source: rep.source,
        status: rep.status,
        isDefault: rep.is_default === 1,
        totalDurationSeconds: rep.total_duration_seconds,
        partCount: rep.part_count,
        provenance: rep.provenance ? JSON.parse(rep.provenance) : null,
        parts: parts.map((p) => ({
          id: p.id,
          disc: p.disc_number,
          part: p.part_number,
          fileAssetId: p.file_asset_id,
          title: p.title,
          durationSeconds: p.duration_seconds,
          status: p.status,
        })),
      });
    }
    const work = await this.db
      .selectFrom("works")
      .leftJoin("authors", "authors.identity_id", "works.author_identity_id")
      .select([
        "works.title",
        "works.series_name",
        "works.series_position",
        "authors.name as author",
      ])
      .where("works.identity_id", "=", row.work_identity_id)
      .executeTakeFirst();
    return {
      identityId: row.identity_id,
      workIdentityId: row.work_identity_id,
      title: work?.title ?? row.identity_id,
      author: work?.author ?? null,
      seriesName: work?.series_name ?? null,
      seriesPosition: work?.series_position ?? null,
      subtitle: row.subtitle,
      language: row.language,
      abridged: row.abridged,
      publisher: row.publisher,
      publicationDate: row.publication_date,
      isbn: row.isbn,
      totalDurationSeconds: row.total_duration_seconds,
      expectedPartCount: row.expected_part_count,
      monitored: row.monitored === 1,
      manualLocks: JSON.parse(row.manual_locks) as string[],
      narrators: await this.listNarrators(editionIdentityId),
      representations,
      chapters: await this.getChapters(editionIdentityId),
    };
  }
}
