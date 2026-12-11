import { afterEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { domainCategoryBody, readDomainCategoryMatrix, saveDomainCategories } from "./services/domainCategories.js";

describe("ST055 category per domain × client", () => {
  let ctx: TestDbContext;
  afterEach(async () => ctx?.cleanup());

  const client = async (id: string, category: string | null, kind: "qbittorrent" | "deluge" = "qbittorrent") =>
    ctx.handle.db
      .insertInto("download_clients")
      .values({
        id,
        name: id,
        kind,
        enabled: 1,
        priority: 0,
        host: "fixture.invalid",
        port: 1,
        use_ssl: 0,
        url_base: null,
        username: null,
        password: null,
        api_key: null,
        category,
        settings: "{}",
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
  const allow = async () => undefined;

  it("reads every client with its own cells and the per-domain defaults", async () => {
    ctx = await createSqliteTestDb();
    await client("alpha", "everything");
    await client("beta", null);
    await saveDomainCategories(ctx.handle.db, "beta", { categories: { movie: "films", series: "tv" } }, allow);
    const matrix = await readDomainCategoryMatrix(ctx.handle.db);
    expect(matrix.domains.map((row) => row.domain)).toEqual(["movie", "series", "music", "book", "comic", "audiobook"]);
    expect(matrix.domains.find((row) => row.domain === "book")?.defaults).toEqual(["mediarr-book-work", "mediarr-book-edition"]);
    expect(matrix.clients).toEqual([
      { id: "alpha", name: "alpha", enabled: true, clientCategory: "everything", categories: {} },
      { id: "beta", name: "beta", enabled: true, clientCategory: null, categories: { movie: "films", series: "tv" } },
    ]);
  });

  it("persists and clears an explicit Deluge Music label through the category request contract", async () => {
    ctx = await createSqliteTestDb();
    await client("deluge", "global", "deluge");
    await saveDomainCategories(ctx.handle.db, "deluge", { categories: { movie: "movies" } }, allow);
    const setMusic = domainCategoryBody.parse({ categories: { music: "music" } });
    await saveDomainCategories(ctx.handle.db, "deluge", setMusic, allow);

    const matrix = await readDomainCategoryMatrix(ctx.handle.db);
    expect(matrix.domains.find((row) => row.domain === "music")?.defaults).toEqual(["mediarr-music"]);
    expect(matrix.clients[0]?.categories).toEqual({ movie: "movies", music: "music" });

    const clearMusic = domainCategoryBody.parse({ categories: { music: null } });
    await saveDomainCategories(ctx.handle.db, "deluge", clearMusic, allow);
    expect((await readDomainCategoryMatrix(ctx.handle.db)).clients[0]?.categories).toEqual({ movie: "movies" });
  });

  it("merges cells, clears empty ones and refuses reserved or unsafe values", async () => {
    ctx = await createSqliteTestDb();
    await client("alpha", null);
    await saveDomainCategories(ctx.handle.db, "alpha", { categories: { movie: "films", book: "books" } }, allow);
    const next = await saveDomainCategories(ctx.handle.db, "alpha", { categories: { movie: null, comic: "comics" } }, allow);
    expect(next).toEqual({ book: "books", comic: "comics" });
    await expect(
      saveDomainCategories(ctx.handle.db, "alpha", { categories: { movie: "mediarr-adult-x" } }, allow)
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(saveDomainCategories(ctx.handle.db, "alpha", { categories: { movie: "a/b" } }, allow)).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  it("writes nothing when the runtime mode refuses the change", async () => {
    ctx = await createSqliteTestDb();
    await client("alpha", null);
    await expect(
      saveDomainCategories(ctx.handle.db, "alpha", { categories: { movie: "films" } }, async () => {
        throw new Error("denied");
      })
    ).rejects.toThrow("denied");
    expect((await readDomainCategoryMatrix(ctx.handle.db)).clients[0]?.categories).toEqual({});
  });
});
