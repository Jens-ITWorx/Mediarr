import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "@mediarr/domain";
import { AudiobookRepository } from "./repository.js";

for (const dialect of await testDialects()) {
  describe(`AudiobookRepository [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let repo: AudiobookRepository;
    beforeEach(async () => {
      ctx = await dialect.create();
      repo = new AudiobookRepository(ctx.handle.db);
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    it("dedupes author + work; creates an edition with narrators + identifier aliases", async () => {
      const a1 = await repo.findOrCreateAuthor({ name: "Brandon Sanderson" });
      const a2 = await repo.findOrCreateAuthor({ name: "Brandon Sanderson" });
      expect(a2).toBe(a1);
      const w = await repo.findOrCreateWork(a1, { title: "The Way of Kings", seriesName: "Stormlight", seriesPosition: 1 });
      const ed = await repo.createEdition({ workIdentityId: w, language: "en", abridged: false, narrators: ["Michael Kramer", "Kate Reading"], isbn: "9780765326355", identifiers: [{ type: "audible-asin", value: "B0036WYCB2", provider: "audible" }] });
      const agg = await repo.getEdition(ed);
      expect(agg).toMatchObject({ title: "The Way of Kings", author: "Brandon Sanderson", seriesName: "Stormlight", seriesPosition: 1 });

      expect(await repo.listNarrators(ed)).toEqual(["Michael Kramer", "Kate Reading"]);
      // ids resolve back to the SAME Mediarr identity (evidence, not the key)
      expect(await repo.findEditionByIdentifier("audible.asin", "B0036WYCB2")).toBe(ed);
      expect(await repo.findEditionByIdentifier("isbn", "9780765326355")).toBe(ed);
    });

    it("detects duplicate editions but lets narrator/language/abridged variants coexist", async () => {
      const a = await repo.findOrCreateAuthor({ name: "Frank Herbert" });
      const w = await repo.findOrCreateWork(a, { title: "Dune" });
      const ed1 = await repo.createEdition({ workIdentityId: w, language: "en", abridged: false, narrators: ["Scott Brick"] });

      // same work + same narrator + language + abridged → duplicate
      expect(await repo.findDuplicateEdition({ workIdentityId: w, narrators: ["Scott Brick"], language: "en", abridged: false })).toBe(ed1);
      // a different narrator is a legitimate NEW edition, not a duplicate
      expect(await repo.findDuplicateEdition({ workIdentityId: w, narrators: ["Simon Vance"], language: "en", abridged: false })).toBeNull();
      const ed2 = await repo.createEdition({ workIdentityId: w, language: "en", narrators: ["Simon Vance"] });
      expect(ed2).not.toBe(ed1);
      expect(await repo.listEditionsForWork(w)).toHaveLength(2); // two audiobook editions coexist
    });

    it("does not confuse a narrator containing a delimiter with two distinct narrators", async () => {
      const workIdentityId = await repo.findOrCreateWork(
        await repo.findOrCreateAuthor({ name: "Delimiter" }),
        { title: "Delimiter" }
      );
      await repo.createEdition({ workIdentityId, narrators: ["A|B"] });
      expect(await repo.findDuplicateEdition({ workIdentityId, narrators: ["A", "B"] })).toBeNull();
    });

    it("refuses ambiguous duplicate Editions rather than picking the first", async () => {
      const workIdentityId = await repo.findOrCreateWork(
        await repo.findOrCreateAuthor({ name: "Ambiguity" }),
        { title: "Ambiguity" }
      );
      await repo.createEdition({ workIdentityId, narrators: ["Reader"] });
      await repo.createEdition({ workIdentityId, narrators: ["reader"] });
      await expect(
        repo.findDuplicateEdition({ workIdentityId, narrators: ["READER"] })
      ).rejects.toMatchObject({ statusCode: 409 });
    });

    it("an ebook and an audiobook of the SAME work coexist as siblings", async () => {
      const books = new BookRepository(ctx.handle.db);
      const a = await books.createAuthor({ name: "Andy Weir" });
      const w = await books.addWork(a, { title: "Project Hail Mary" });
      await books.addEdition(w, { kind: "ebook", isbn: "9780593135204" });
      const audio = await repo.createEdition({ workIdentityId: w, narrators: ["Ray Porter"] });
      // ebook lives in book_editions; audiobook edition lives in audiobook_editions — same work anchor
      const ebooks = await ctx.handle.db.selectFrom("book_editions").selectAll().where("work_identity_id", "=", w).execute();
      expect(ebooks).toHaveLength(1);
      expect(ebooks[0]!.kind).toBe("ebook");
      expect((await repo.getEditionRow(audio))!.work_identity_id).toBe(w);
    });

    it("persists representations, ordered parts and chapters", async () => {
      const a = await repo.findOrCreateAuthor({ name: "A" });
      const w = await repo.findOrCreateWork(a, { title: "W" });
      const ed = await repo.createEdition({ workIdentityId: w });
      const rep = await repo.createRepresentation({ editionIdentityId: ed, kind: "multi-file", source: "acquired", container: "mpeg-audio" });
      await repo.addPart({ representationId: rep, disc: 1, part: 2, status: "present", durationSeconds: 100 });
      await repo.addPart({ representationId: rep, disc: 1, part: 1, status: "present", durationSeconds: 100 });
      const parts = await repo.listParts(rep);
      expect(parts.map((p) => p.part_number)).toEqual([1, 2]); // ordered by disc,part
      await repo.setChapters(ed, [{ idx: 0, title: "Ch1", startSeconds: 0, endSeconds: 100, source: "embedded", locked: false, provenance: null }]);
      const agg = await repo.getEdition(ed);
      expect(agg!.chapters).toHaveLength(1);
      expect(agg!.representations[0]!.parts).toHaveLength(2);
    });
  });
}
