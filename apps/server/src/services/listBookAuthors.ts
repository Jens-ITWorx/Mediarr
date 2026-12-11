import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { BookRepository, IdentityRepository, MetadataRepository } from "@mediarr/domain";
import type { RemoteListItem } from "@mediarr/metadata";

export interface ListBookWorkCandidate {
  olid: string;
  title: string;
  firstPublishYear: number | null;
  authors: string[];
}
export type SearchListBookWorks = (
  query: string,
  limit: number,
  signal?: AbortSignal
) => Promise<ListBookWorkCandidate[]>;
const normalize = (value: string) =>
  value.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");

/** One bounded provider request for exact work evidence; never guess an author from a partial title. */
export function createListBookAuthorResolver(
  db: Db,
  searchWorks: SearchListBookWorks,
  options: { signal?: AbortSignal } = {}
) {
  return async (item: RemoteListItem): Promise<string | null> => {
    options.signal?.throwIfAborted();
    if (item.year == null || !Number.isInteger(item.year) || !item.title.trim()) return null;
    const hits = await searchWorks(item.title, 25, options.signal);
    options.signal?.throwIfAborted();
    // A full page cannot prove uniqueness: there may be an equally matching work on page two.
    if (hits.length >= 25) return null;
    const matches = hits.filter(
      (hit) => normalize(hit.title) === normalize(item.title) && hit.firstPublishYear === item.year
    );
    if (matches.length !== 1) return null;
    const candidate = matches[0]!;
    if (!/^OL\d+W$/i.test(candidate.olid)) return null;
    const authors = candidate.authors.map((name) => name.trim()).filter(Boolean);
    if (authors.length !== 1) return null;
    const authorName = authors[0]!;
    const normalizedAuthor = normalize(authorName);
    return db.transaction().execute(async (trx) => {
      options.signal?.throwIfAborted();
      await trx
        .insertInto("app_settings")
        .values({ key: "internal.list-materialization-lock", value: "1", updated_at: nowIso() })
        .onConflict((oc) => oc.column("key").doUpdateSet({ value: "1", updated_at: nowIso() }))
        .execute();
      const holders = await new IdentityRepository(trx).findByExternalAlias(
        "openlibrary",
        "work",
        candidate.olid
      );
      if (holders.length > 1) return null;
      for (const id of holders) {
        const work = await trx
          .selectFrom("works")
          .select(["title", "first_published_year", "author_identity_id"])
          .where("identity_id", "=", id)
          .executeTakeFirst();
        if (
          !work ||
          normalize(work.title) !== normalize(item.title) ||
          work.first_published_year !== item.year
        )
          return null;
        const author = await trx
          .selectFrom("authors")
          .select(["name"])
          .where("identity_id", "=", work.author_identity_id)
          .executeTakeFirst();
        if (!author || normalize(author.name) !== normalizedAuthor) return null;
      }
      const authorRows = await trx.selectFrom("authors").select(["identity_id", "name"]).execute();
      // Sort keys are operator-controlled ordering hints, never author identity evidence.
      const existing = authorRows.filter((row) => normalize(row.name) === normalizedAuthor);
      if (existing.length > 1) return null;
      const authorId =
        existing[0]?.identity_id ??
        (await new BookRepository(trx).createAuthor({
          name: authorName,
          sortName: normalizedAuthor,
          monitored: false,
        }));
      await new MetadataRepository(trx).setField(
        authorId,
        `listWorkEvidence:${candidate.olid}`,
        {
          workId: candidate.olid,
          title: candidate.title,
          year: candidate.firstPublishYear,
          author: authorName,
        },
        { provider: "openlibrary", sourceId: candidate.olid }
      );
      options.signal?.throwIfAborted();
      return authorId;
    });
  };
}
