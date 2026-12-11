import { randomUUID } from "node:crypto";
import type { Db, FileAssetsTable } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { IdentityRepository } from "./identity.js";
import { withBookIsbnAdmission } from "./book-isbn-admission.js";

export interface BookWorkMonitoring {
  stored: boolean | null;
  author: boolean | null;
  effective: boolean | null;
}

export function bookWorkMonitoring(workValue: unknown, authorValue: unknown): BookWorkMonitoring {
  const flag = (value: unknown) => (value === 1 ? true : value === 0 ? false : null);
  const stored = flag(workValue);
  const author = flag(authorValue);
  return {
    stored,
    author,
    effective: stored === null || author === null ? null : stored && author,
  };
}

export interface BookEditionMonitoring {
  stored: boolean | null;
  work: boolean | null;
  author: boolean | null;
  effective: boolean | null;
}

export function bookEditionMonitoring(
  editionValue: unknown,
  workValue: unknown,
  authorValue: unknown
): BookEditionMonitoring {
  const parents = bookWorkMonitoring(workValue, authorValue);
  const stored = editionValue === 1 ? true : editionValue === 0 ? false : null;
  return {
    stored,
    work: parents.stored,
    author: parents.author,
    effective: stored === null || parents.effective === null ? null : stored && parents.effective,
  };
}

export interface WorkAggregate {
  identityId: string;
  authorIdentityId: string;
  title: string;
  firstPublishedYear: number | null;
  seriesName: string | null;
  seriesPosition: number | null;
  monitored: boolean;
  monitoring: BookWorkMonitoring;
  editions: {
    id: string;
    isbn: string | null;
    language: string | null;
    editionName: string | null;
    kind: "ebook" | "audiobook" | "print-ref";
    narrator: string | null;
    monitored: boolean;
    monitoring: BookEditionMonitoring | null;
    assets: { format: string; partNumber: number | null; file: FileAssetsTable }[];
  }[];
}

/**
 * Books/audiobooks: Author → Work → Edition → FormatAsset. The abstract WORK is the identity
 * anchor (survives provider ID changes — the Readarr failure mode); an ISBN identifies an
 * EDITION only. An ebook and an audiobook of the same work coexist as sibling editions.
 */
export class BookRepository {
  readonly #identities: IdentityRepository;

  constructor(private readonly db: Db) {
    this.#identities = new IdentityRepository(db);
  }

  async createAuthor(input: {
    name: string;
    sortName?: string;
    monitored?: boolean;
  }): Promise<string> {
    const identityId = await this.#identities.create("author");
    await this.db
      .insertInto("authors")
      .values({
        identity_id: identityId,
        name: input.name,
        sort_name: input.sortName ?? input.name.toLowerCase(),
        monitored: input.monitored === false ? 0 : 1,
        added_at: nowIso(),
      })
      .execute();
    return identityId;
  }

  async addWork(
    authorIdentityId: string,
    input: {
      title: string;
      seriesName?: string;
      seriesPosition?: number;
      firstPublishedYear?: number;
    }
  ): Promise<string> {
    const identityId = await this.#identities.create("work");
    await this.db
      .insertInto("works")
      .values({
        identity_id: identityId,
        author_identity_id: authorIdentityId,
        title: input.title,
        series_name: input.seriesName ?? null,
        series_position: input.seriesPosition ?? null,
        first_published_year: input.firstPublishedYear ?? null,
        monitored: 1,
      })
      .execute();
    return identityId;
  }

  async addEdition(
    workIdentityId: string,
    input: {
      kind: "ebook" | "audiobook" | "print-ref";
      isbn?: string;
      language?: string;
      editionName?: string;
      narrator?: string;
    }
  ): Promise<string> {
    if (!this.db.isTransaction)
      return this.db
        .transaction()
        .execute((trx) => new BookRepository(trx).addEdition(workIdentityId, input));
    const id = randomUUID();
    return withBookIsbnAdmission(
      this.db,
      {
        owner: { kind: "book-edition", id },
        isbn: input.isbn ?? null,
        operation: "create",
      },
      async (trx) => {
        await trx
          .insertInto("book_editions")
          .values({
            id,
            work_identity_id: workIdentityId,
            isbn: input.isbn ?? null,
            language: input.language ?? null,
            edition_name: input.editionName ?? null,
            kind: input.kind,
            narrator: input.narrator ?? null,
            monitored: 1,
          })
          .execute();
        return id;
      }
    );
  }

  async attachFormatAsset(
    editionId: string,
    fileAssetId: string,
    format: string,
    partNumber?: number
  ): Promise<void> {
    await this.db
      .insertInto("edition_format_assets")
      .values({
        edition_id: editionId,
        file_asset_id: fileAssetId,
        format,
        part_number: partNumber ?? null,
      })
      .execute();
  }

  async getWork(workIdentityId: string): Promise<WorkAggregate | null> {
    const work = await this.db
      .selectFrom("works")
      .leftJoin("authors", "authors.identity_id", "works.author_identity_id")
      .selectAll("works")
      .select("authors.monitored as author_monitored")
      .where("works.identity_id", "=", workIdentityId)
      .executeTakeFirst();
    if (!work) return null;
    const editions = await this.db
      .selectFrom("book_editions")
      .selectAll()
      .where("work_identity_id", "=", workIdentityId)
      .orderBy("id")
      .execute();
    const assets = await this.db
      .selectFrom("edition_format_assets")
      .innerJoin("file_assets", "file_assets.id", "edition_format_assets.file_asset_id")
      .select([
        "edition_format_assets.edition_id",
        "edition_format_assets.format",
        "edition_format_assets.part_number",
      ])
      .selectAll("file_assets")
      .where(
        "edition_format_assets.edition_id",
        "in",
        editions.length ? editions.map((e) => e.id) : [""]
      )
      .execute();

    return {
      identityId: work.identity_id,
      authorIdentityId: work.author_identity_id,
      title: work.title,
      firstPublishedYear: work.first_published_year,
      seriesName: work.series_name,
      seriesPosition: work.series_position,
      monitored: work.monitored === 1,
      monitoring: bookWorkMonitoring(work.monitored, work.author_monitored),
      editions: editions.map((e) => ({
        id: e.id,
        isbn: e.isbn,
        language: e.language,
        editionName: e.edition_name,
        kind: e.kind,
        narrator: e.narrator,
        monitored: e.monitored === 1,
        monitoring:
          e.kind === "ebook"
            ? bookEditionMonitoring(e.monitored, work.monitored, work.author_monitored)
            : null,
        assets: assets
          .filter((a) => a.edition_id === e.id)
          .map(({ edition_id: _e, format, part_number, ...file }) => ({
            format,
            partNumber: part_number,
            file: file as FileAssetsTable,
          })),
      })),
    };
  }
}
