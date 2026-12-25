import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { applyPlan, planFromArr, readArrSnapshot } from "./index.js";

/**
 * Slice 6 (owner decision 2026-12-16): a kept Readarr brings in the books it follows, not only their
 * authors, and a later sync adds only the books that are new. Fixture shapes follow Readarr v1
 * (/author, /book with authorId, foreignBookId, releaseDate, seriesTitle, monitored).
 */
const AUTHORS = [{ id: 1, authorName: "Ursula K. Le Guin", monitored: true }];
const BOOKS: Record<string, unknown>[] = [
  { id: 10, authorId: 1, title: "A Wizard of Earthsea", foreignBookId: "13642", releaseDate: "1968-01-01T00:00:00Z", seriesTitle: "Earthsea Cycle", monitored: true },
  { id: 11, authorId: 1, title: "The Lathe of Heaven", foreignBookId: "59924", releaseDate: "1971-01-01T00:00:00Z", monitored: false },
];

let server: Server;
let baseUrl: string;
beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const send = (b: unknown): void => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(b));
    };
    switch (url.pathname) {
      case "/api/v1/system/status":
        return send({ version: "0.4.0" });
      case "/api/v1/author":
        return send(AUTHORS);
      case "/api/v1/book":
        return send(BOOKS);
      case "/api/v1/config/naming":
        return send({});
      default:
        if (url.pathname.startsWith("/api/v1/")) return send([]);
        res.statusCode = 404;
        return res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const http = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], timeoutMs: 5_000 });
let dbCtx: TestDbContext;
beforeEach(async () => {
  dbCtx = await createSqliteTestDb();
});

const read = () => readArrSnapshot(http, { app: "readarr", url: baseUrl, apiKey: "k" });

describe("Readarr books on a kept source", () => {
  it("imports an author with the books it follows, then only what is new", async () => {
    const db = dbCtx.handle.db;
    const plan = await planFromArr(db, await read());
    const author = plan.items.find((i) => i.kind === "author")!;
    expect([author.name, author.action, author.detail]).toEqual(["Ursula K. Le Guin", "create", "2 books"]);
    expect(await applyPlan(db, plan)).toMatchObject({ created: expect.any(Number), failed: [] });

    const works = await db.selectFrom("works").select(["title", "series_name", "first_published_year", "monitored"]).orderBy("title").execute();
    expect(works).toEqual([
      { title: "A Wizard of Earthsea", series_name: "Earthsea Cycle", first_published_year: 1968, monitored: 1 },
      { title: "The Lathe of Heaven", series_name: null, first_published_year: 1971, monitored: 0 },
    ]);
    const goodreads = await db.selectFrom("external_aliases").select("value").where("provider", "=", "goodreads").execute();
    expect(goodreads.map((a) => a.value).sort()).toEqual(["13642", "59924"]);

    // Nothing new: the author is skipped.
    expect((await planFromArr(db, await read())).items.find((i) => i.kind === "author")?.action).toBe("skip-exists");

    // Readarr gains a book: the next sync merges just that one.
    BOOKS.push({ id: 12, authorId: 1, title: "The Dispossessed", foreignBookId: "13651", releaseDate: "1974-05-01T00:00:00Z", monitored: true });
    try {
      const next = await planFromArr(db, await read());
      expect(next.items.find((i) => i.kind === "author")?.action).toBe("merge");
      expect(await applyPlan(db, next)).toMatchObject({ merged: 1, failed: [] });
      expect(await db.selectFrom("works").select("title").execute()).toHaveLength(3);
      expect(await db.selectFrom("authors").select("identity_id").execute()).toHaveLength(1);
    } finally {
      BOOKS.splice(2);
    }
  });
});
