import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { chooseEnclosure, parsePeriodicalFeed } from "./feed.js";
import { PeriodicalRepository } from "./repository.js";

const feed = `<?xml version="1.0"?><rss version="2.0"><channel><title>Weekly</title>
<item><guid>issue-1</guid><title>Issue 1</title><pubDate>Mon, 02 Nov 2026 08:00:00 GMT</pubDate>
<enclosure url="https://fixture.invalid/1.epub" type="application/epub+zip" length="100"/>
<enclosure url="https://fixture.invalid/1.pdf" type="application/pdf" length="200"/>
</item></channel></rss>`;

describe("OM110 periodical format preference", () => {
  it("keeps every enclosure and picks by preference with fallback", () => {
    const [item] = parsePeriodicalFeed(feed).items;
    expect(item!.enclosures?.map((enclosure) => enclosure.format)).toEqual(["epub", "pdf"]);
    expect(chooseEnclosure(item!, ["pdf", "epub"]).format).toBe("pdf");
    expect(chooseEnclosure(item!, ["pdf", "epub"]).enclosureUrl).toBe("https://fixture.invalid/1.pdf");
    expect(chooseEnclosure(item!, ["cbz", "epub"]).format).toBe("epub");
    expect(chooseEnclosure(item!, ["cbz"])).toEqual(item);
    expect(chooseEnclosure(item!, ["pdf"]).guid).toBe("issue-1");
  });

  describe("repository", () => {
    let ctx: TestDbContext;
    beforeAll(async () => {
      ctx = await createSqliteTestDb();
    });
    afterAll(async () => {
      await ctx?.cleanup();
    });
    it("stores the preferred edition and keeps the preference order", async () => {
      const repo = new PeriodicalRepository(ctx.handle.db);
      const parsed = parsePeriodicalFeed(feed);
      const publication = await repo.createPublication({
        feedUrl: "https://fixture.invalid/weekly.xml",
        meta: parsed.meta,
        monitored: true,
        formats: ["pdf", "epub"],
      });
      expect((await repo.getPublication(publication))?.formats).toEqual(["pdf", "epub"]);
      const issueId = await repo.upsertIssue(publication, parsed.items[0]!);
      const row = await ctx.handle.db
        .selectFrom("periodical_issues")
        .select(["format", "enclosure_url"])
        .where("identity_id", "=", issueId)
        .executeTakeFirstOrThrow();
      expect(row).toEqual({ format: "pdf", enclosure_url: "https://fixture.invalid/1.pdf" });
    });
  });
});
