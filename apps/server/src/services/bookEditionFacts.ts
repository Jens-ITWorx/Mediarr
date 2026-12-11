import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError, ErrorCode, canonicalBookIsbn } from "@mediarr/contracts";
import { lockBookIsbnWrite, nowIso, sql, type Db, type BookEditionsTable, type BookEditionBibliographyTable } from "@mediarr/database";
import { EventLog } from "@mediarr/jobs";
import type { MetadataOrchestrator } from "@mediarr/metadata";

const text = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\u0000-\u001f\u007f-\u009f]+$/);
const credits = z.object({ originalTitle: text(500).nullable(), translators: z.array(text(200)).min(1).max(32).nullable() }).strict();
export const translationCreditsBody = credits.extend({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const providerFacts = z.object({ version: z.literal(1), provider: z.literal("openlibrary"), providerEditionId: z.string().regex(/^OL[1-9]\d{0,15}M$/),
  isbns: z.array(z.string().regex(/^97[89]\d{10}$/)).min(1).max(100), publisher: text(4096).nullable(), publishDate: text(100).nullable(),
  pageCount: z.number().int().positive().max(1_000_000).nullable(), cover: z.string().regex(/^https:\/\/covers\.openlibrary\.org\/b\/id\/[1-9]\d{0,15}-L\.jpg$/).nullable(),
  originalTitle: text(500).nullable(), translators: z.array(text(200)).min(1).max(32).nullable() }).strict();
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const binding = (row: BookEditionsTable) => digest([row.id, row.work_identity_id, row.isbn, row.language, row.edition_name, row.kind]);
const changed = () => new AppError(ErrorCode.CONFLICT, "Edition or its bibliographic facts changed. Reload before continuing.", 409);
function bibliographyRows(db: Db) {
  return db.selectFrom("book_edition_bibliography").select(["edition_id", "binding_hash", "fetched_at", "updated_at",
    sql<string | null>`case when length(provider_value) <= 32768 then provider_value else null end`.as("provider_value"),
    sql<string | null>`case when length(manual_credits) <= 8192 then manual_credits else null end`.as("manual_credits")]);
}
function parse<T>(schema: z.ZodType<T>, raw: string | null | undefined): T | null {
  if (!raw || raw.length > 32_768) return null;
  try { return schema.parse(JSON.parse(raw)); } catch { return null; }
}
async function snapshot(db: Db, id: string) {
  const edition = await db.selectFrom("book_editions").selectAll().where("id", "=", id).executeTakeFirst();
  if (!edition) throw new AppError(ErrorCode.NOT_FOUND, "Edition not found", 404);
  const row = await bibliographyRows(db).where("edition_id", "=", id).executeTakeFirst();
  return { edition, row, bindingHash: binding(edition), revision: digest([binding(edition), row ?? null]) };
}
function publicFacts(edition: BookEditionsTable, row: BookEditionBibliographyTable | undefined) {
  const revision = digest([binding(edition), row ?? null]), live = row?.binding_hash === binding(edition);
  const parsed = live ? parse(providerFacts, row.provider_value) : null;
  const provider = parsed?.isbns.includes(canonicalBookIsbn(edition.isbn) ?? "") ? parsed : null;
  const manual = live ? parse(credits, row.manual_credits) : null;
  const date = provider?.publishDate ?? null;
  const year = date && /^\d{4}$/.test(date) && Number(date) >= 1 ? Number(date) :
    date && /^\d{4}-\d{2}-\d{2}$/.test(date) && Number(date.slice(0, 4)) >= 1 && Number.isFinite(Date.parse(`${date}T00:00:00Z`)) && new Date(`${date}T00:00:00Z`).toISOString().startsWith(date) ? Number(date.slice(0, 4)) : null;
  return { publisher: provider?.publisher ?? null, publishDate: date, year, pageCount: provider?.pageCount ?? null,
    coverUrl: provider?.cover ? `/api/v1/books/editions/${edition.id}/cover?v=${revision}` : null,
    originalTitle: manual ? manual.originalTitle : provider?.originalTitle ?? null,
    translators: manual ? manual.translators : provider?.translators ?? null,
    revision, sourceProvider: provider ? "openlibrary" : null, creditsSourceProvider: manual ? "manual" : provider ? "openlibrary" : null,
    fetchedAt: provider ? row!.fetched_at : null };
}

export async function readBookEditionFacts(db: Db, id: string) {
  const state = await snapshot(db, id);
  return publicFacts(state.edition, state.row);
}
/** Bounded read projection. Work-wide publisher/page/cover values are never copied to an edition. */
export async function projectBookEditionFacts(db: Db, workId: string, editions: readonly { id: string; isbn: string | null; language: string | null; editionName: string | null; kind: BookEditionsTable["kind"] }[]) {
  const out = new Map<string, ReturnType<typeof publicFacts>>();
  for (let offset = 0; offset < Math.min(editions.length, 1000); offset += 200) {
    const input = editions.slice(offset, offset + 200), ids = input.map(row => row.id);
    const [current, rows] = await Promise.all([
      db.selectFrom("book_editions").selectAll().where("id", "in", ids).where("work_identity_id", "=", workId).execute(),
      bibliographyRows(db).where("edition_id", "in", ids).execute(),
    ]);
    for (const expected of input) {
      const edition = current.find(row => row.id === expected.id);
      if (!edition || binding(edition) !== binding({ ...edition, isbn: expected.isbn, language: expected.language, edition_name: expected.editionName, kind: expected.kind })) throw changed();
      out.set(edition.id, publicFacts(edition, rows.find(row => row.edition_id === edition.id)));
    }
  }
  return out;
}
export async function refreshBookEditionFacts(db: Db, id: string, metadata: Pick<MetadataOrchestrator, "fetchProvider">,
  authorize: (trx: Db) => Promise<void>, signal?: AbortSignal) {
  const before = await snapshot(db, id), isbn = canonicalBookIsbn(before.edition.isbn);
  if (!isbn || before.edition.kind !== "ebook") throw new AppError(ErrorCode.CONFLICT, "An ebook edition needs a valid exact ISBN before edition metadata can be refreshed.", 409);
  await db.transaction().execute(async trx => {
    await lockBookIsbnWrite(trx); await authorize(trx);
    if ((await snapshot(trx, id)).revision !== before.revision) throw changed();
  });
  signal?.throwIfAborted();
  const result = await metadata.fetchProvider("openlibrary", { domain: "book", aliasValue: `edition-isbn:${isbn}` }, { priority: "foreground", fresh: true, ...(signal ? { signal } : {}) });
  const parsed = providerFacts.safeParse(result.fields.editionBibliography);
  if (!parsed.success) throw new AppError(ErrorCode.CONFLICT, "The provider returned no usable exact edition facts.", 409);
  const facts = parsed.data;
  if (!facts.isbns.includes(isbn)) throw changed();
  await db.transaction().execute(async trx => {
    await lockBookIsbnWrite(trx); await authorize(trx); signal?.throwIfAborted();
    const current = await snapshot(trx, id);
    if (current.revision !== before.revision) throw changed();
    const at = nowIso(), value = { edition_id: id, binding_hash: current.bindingHash, provider_value: JSON.stringify(facts),
      manual_credits: current.row?.binding_hash === current.bindingHash ? current.row.manual_credits : null, fetched_at: at, updated_at: at };
    await trx.insertInto("book_edition_bibliography").values(value).onConflict(c => c.column("edition_id").doUpdateSet(value)).execute();
    await authorize(trx); signal?.throwIfAborted();
  });
  return { bibliographicFacts: await readBookEditionFacts(db, id) };
}
export async function saveBookTranslationCredits(db: Db, id: string, raw: z.infer<typeof translationCreditsBody>, authorize: (trx: Db) => Promise<void>, actorId: string) {
  const { expectedRevision, ...value } = translationCreditsBody.parse(raw);
  await db.transaction().execute(async trx => {
    await lockBookIsbnWrite(trx); await authorize(trx);
    const current = await snapshot(trx, id);
    if (current.revision !== expectedRevision || current.edition.kind !== "ebook") throw changed();
    const live = current.row?.binding_hash === current.bindingHash, at = nowIso();
    const stored = { edition_id: id, binding_hash: current.bindingHash, manual_credits: JSON.stringify(value),
      provider_value: live ? current.row!.provider_value : null, fetched_at: live ? current.row!.fetched_at : null, updated_at: at };
    await trx.insertInto("book_edition_bibliography").values(stored).onConflict(c => c.column("edition_id").doUpdateSet(stored)).execute();
    await new EventLog(trx).append("books.edition.translation-credits.updated", { resourceRef: `book-edition:${id}`, payload: { actorUserId: actorId } });
    await authorize(trx);
  });
  return { bibliographicFacts: await readBookEditionFacts(db, id) };
}
export async function bookEditionCover(db: Db, id: string): Promise<string | null> {
  const state = await snapshot(db, id);
  if (state.row?.binding_hash !== state.bindingHash) return null;
  const facts = parse(providerFacts, state.row.provider_value);
  return facts?.isbns.includes(canonicalBookIsbn(state.edition.isbn) ?? "") ? facts.cover : null;
}
