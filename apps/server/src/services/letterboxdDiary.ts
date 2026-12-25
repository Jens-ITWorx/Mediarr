import { createHash, randomUUID } from "node:crypto";
import type { Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";

const MAX_ROWS = 1000;
const normalize = (s: string) => s.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const conflict = () => new AppError(ErrorCode.CONFLICT, "Diary review expired or library/history changed; review the CSV again", 409);
const invalid = (message: string) => new AppError(ErrorCode.VALIDATION_FAILED, message, 400);

/** Bounded strict CSV, including quoted commas/newlines; malformed exports never partly apply. */
export function parseDiaryCsv(text: string, kind: "diary" | "watched" | "ratings" = "diary") {
  if (Buffer.byteLength(text, "utf8") > 2 * 1024 * 1024 || text.includes("\0")) throw invalid("CSV exceeds the 2 MiB limit or contains invalid text");
  const rows: string[][] = []; let row: string[] = [], field = "", quoted = false, closed = false;
  const cell = () => { row.push(field); field = ""; closed = false; };
  const line = () => { cell(); if (row.some(x => x.trim())) rows.push(row); row = []; if (rows.length > MAX_ROWS + 1) throw invalid("Split the CSV into at most 1,000 entries"); };
  text = text.replace(/^\uFEFF/u, "");
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') { quoted = false; closed = true; }
      else field += ch;
    } else if (ch === ",") cell();
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; line(); }
    else if (closed) throw invalid("Unexpected text after a quoted CSV field");
    else if (ch === '"') { if (field) throw invalid("Invalid CSV quoting"); quoted = true; }
    else field += ch;
    if (field.length > 4096) throw invalid("CSV field is too long");
  }
  if (quoted) throw invalid("Unclosed quoted CSV field");
  line();
  const header = rows.shift()?.map(x => x.trim().toLowerCase());
  if (!header || new Set(header).size !== header.length || !header.includes("name") || !header.includes("year") || !header.includes("letterboxd uri")) throw invalid("Use Letterboxd diary.csv, watched.csv or ratings.csv with Name, Year and Letterboxd URI");
  if (header.includes("review")) throw invalid("Use diary.csv, watched.csv or ratings.csv, without review text");
  if (kind === "diary" && !header.includes("watched date")) throw invalid("diary.csv needs a Watched Date column");
  if (kind === "ratings" && !header.includes("rating")) throw invalid("ratings.csv needs a Rating column");
  const get = (r: string[], key: string) => r[header.indexOf(key)]?.trim() ?? "";
  return rows.map((r, index) => {
    if (r.length !== header.length) throw invalid(`CSV row ${index + 2} has an invalid column count`);
    const title = get(r, "name"), year = get(r, "year"), uri = get(r, "letterboxd uri"), rating = get(r, "rating"), date = get(r, "watched date");
    if (!title || title.length > 500 || !/^(18|19|20|21)\d{2}$/u.test(year)) throw invalid(`CSV row ${index + 2} needs a valid title and release year`);
    let url: URL; try { url = new URL(uri); } catch { throw invalid("Invalid Letterboxd URI"); }
    if (url.protocol !== "https:" || url.hostname !== "letterboxd.com" || url.username || url.password || url.port || !/^\/film\/[a-z0-9-]+\/$/u.test(url.pathname) || url.search || url.hash) throw invalid("Use canonical Letterboxd film URIs");
    if ((kind === "ratings" && !rating) || (rating && (!/^[0-5](?:\.5)?$/u.test(rating) || Number(rating) < 0.5 || Number(rating) > 5))) throw invalid("Ratings must be half-star increments from 0.5 to 5");
    if (date && (!/^\d{4}-\d{2}-\d{2}$/u.test(date) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date)) throw invalid("Invalid watched date");
    // Letterboxd's Date is the export/logging date, NOT a proven viewing date.
    return { row: index + 2, title, year: Number(year), sourceKey: url.pathname, ratingHalfStars: rating ? Number(rating) * 2 : null, watchedDate: date || null };
  });
}

async function snapshot(db: Db) {
  const movies = await db.selectFrom("movies").select(["identity_id", "title", "year", "updated_at"]).orderBy("identity_id").limit(50001).execute();
  if (movies.length > 50000) throw invalid("This library exceeds the current 50,000 movie review limit");
  const history = await db.selectFrom("movie_diary_imports").selectAll().orderBy("movie_id").limit(50001).execute();
  return { movies, history };
}
type Receipt = { actorKey: string; expiresAt: number; snapshot: string; matches: { movieId: string; rows: number[]; title: string; year: number; sourceKey: string; ratingHalfStars: number | null; watchedDate: string | null; previousRating: number | null; previousWatchedDate: string | null }[] };

/** Per-app one-shot reviews: no uploaded CSV retained in config, jobs or logs. */
export class LetterboxdDiary {
  private readonly receipts = new Map<string, Receipt>();
  async preview(db: Db, csv: string, actorKey: string, kind: "diary" | "watched" | "ratings" = "diary") {
    const rows = parseDiaryCsv(csv, kind), state = await snapshot(db);
    const matches: Receipt["matches"] = [], unresolved: { row: number; title: string; year: number; reason: "unmatched" | "ambiguous" | "conflicting-entries" }[] = [];
    const grouped = new Map<string, typeof rows>();
    const wanted = new Set(rows.map(row => row.year + ":" + normalize(row.title)));
    const catalog = new Map<string, string | null>();
    for (const movie of state.movies) {
      const key = `${movie.year}:${normalize(movie.title)}`;
      if (wanted.has(key)) catalog.set(key, catalog.has(key) ? null : movie.identity_id);
    }
    for (const row of rows) {
      const id = catalog.get(`${row.year}:${normalize(row.title)}`);
      if (id == null) { unresolved.push({ row: row.row, title: row.title, year: row.year, reason: id === null ? "ambiguous" : "unmatched" }); continue; }
      const entries = grouped.get(id);
      if (entries) entries.push(row);
      else grouped.set(id, [row]);
    }
    const previousById = new Map<string, (typeof state.history)[number]>();
    for (const previous of state.history) {
      if (grouped.has(previous.movie_id) && !previousById.has(previous.movie_id))
        previousById.set(previous.movie_id, previous);
    }
    for (const [movieId, entries] of grouped) {
      const ratings = [...new Set(entries.map(x => x.ratingHalfStars).filter(x => x !== null))];
      if (ratings.length > 1 || new Set(entries.map(x => x.sourceKey)).size !== 1) { for (const entry of entries) unresolved.push({ row: entry.row, title: entry.title, year: entry.year, reason: "conflicting-entries" }); continue; }
      const first = entries[0]!, previous = previousById.get(movieId);
      const watchedDates = [...entries.map(x => x.watchedDate), previous?.watched_date].filter((x): x is string => !!x);
      matches.push({ movieId, rows: entries.map(x => x.row), title: first.title, year: first.year, sourceKey: first.sourceKey, ratingHalfStars: ratings[0] ?? previous?.rating_half_stars ?? null, watchedDate: watchedDates.sort().at(-1) ?? null, previousRating: previous?.rating_half_stars ?? null, previousWatchedDate: previous?.watched_date ?? null });
    }
    for (const [key, r] of this.receipts) if (r.expiresAt <= Date.now()) this.receipts.delete(key);
    while (this.receipts.size >= 16) this.receipts.delete(this.receipts.keys().next().value!);
    const previewToken = randomUUID(), expiresAt = Date.now() + 10 * 60_000;
    this.receipts.set(previewToken, { actorKey, expiresAt, snapshot: digest(state), matches });
    return { previewToken, expiresAt: new Date(expiresAt).toISOString(), matches, unresolved, totalRows: rows.length, scope: "household-presentation" as const };
  }
  async apply(db: Db, token: string, selectedMovieIds: string[], actorKey: string, actorId: string, authorize: (trx: Db) => Promise<void>) {
    const receipt = this.receipts.get(token); this.receipts.delete(token);
    if (!receipt || receipt.actorKey !== actorKey || receipt.expiresAt <= Date.now()) throw conflict();
    const selected = new Set(selectedMovieIds);
    if (!selected.size || selected.size !== selectedMovieIds.length || [...selected].some(id => !receipt.matches.some(x => x.movieId === id))) throw invalid("Select only uniquely matched movies from this review");
    return db.transaction().execute(async trx => {
      await authorize(trx);
      // Writer authority serializes SQLite; PG locks the imported household projection too.
      const { isPostgresDb, sql } = await import("@mediarr/database");
      if (isPostgresDb(trx)) await sql`select pg_advisory_xact_lock(724119587)`.execute(trx);
      if (digest(await snapshot(trx)) !== receipt.snapshot) throw conflict();
      const importedAt = new Date().toISOString();
      for (const row of receipt.matches.filter(x => selected.has(x.movieId))) {
        const values = { rating_half_stars: row.ratingHalfStars, watched_date: row.watchedDate, source_key: row.sourceKey, revision: randomUUID(), imported_by: actorId, imported_at: importedAt };
        await trx.insertInto("movie_diary_imports").values({ movie_id: row.movieId, ...values }).onConflict(c => c.column("movie_id").doUpdateSet(values)).execute();
      }
      await authorize(trx);
      return { imported: selected.size, scope: "household-presentation" as const };
    });
  }
}
