import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { releaseRestrictionScopeSchema, type ReleaseRestrictionSpec } from "@mediarr/contracts";
import { ReleaseRestrictionRepository } from "./release-restriction-repository.js";
import { evaluateReleaseRestrictions } from "./release-restrictions.js";
import type { DecisionTarget } from "./decision.js";

for (const dialect of await testDialects())
  describe(`Audiobook restriction context [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let repo: ReleaseRestrictionRepository;
    const author = randomUUID(),
      work = randomUUID(),
      edition = randomUUID(),
      ebook = randomUUID();
    const target = {
      resourceRef: `audiobook-edition:${edition}`,
      domain: "audiobook",
    } as DecisionTarget;
    beforeEach(async () => {
      ctx = await dialect.create();
      repo = new ReleaseRestrictionRepository(ctx.handle.db);
      const db = ctx.handle.db;
      for (const [id, kind] of [
        [author, "author"],
        [work, "work"],
        [edition, "audiobook-edition"],
      ] as const) {
        await db
          .insertInto("media_identities")
          .values({ id: id!, kind: kind!, created_at: nowIso(), updated_at: nowIso() })
          .execute();
      }
      await db
        .insertInto("authors")
        .values({
          identity_id: author,
          name: "Author",
          sort_name: "author",
          monitored: 1,
          added_at: nowIso(),
        })
        .execute();
      await db
        .insertInto("works")
        .values({
          identity_id: work,
          author_identity_id: author,
          title: "Work",
          series_name: null,
          series_position: null,
          first_published_year: null,
          monitored: 1,
        })
        .execute();
      await db
        .insertInto("audiobook_editions")
        .values({
          identity_id: edition,
          work_identity_id: work,
          subtitle: null,
          language: null,
          abridged: null,
          publisher: null,
          publication_date: null,
          isbn: null,
          total_duration_seconds: null,
          expected_part_count: null,
          quality_profile_id: null,
          monitored: 1,
          manual_locks: "[]",
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
      await db
        .insertInto("book_editions")
        .values({
          id: ebook,
          work_identity_id: work,
          isbn: null,
          language: null,
          edition_name: null,
          kind: "ebook",
          narrator: null,
          monitored: 1,
        })
        .execute();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });
    const spec = (
      name: string,
      scope: ReleaseRestrictionSpec["scope"]
    ): ReleaseRestrictionSpec => ({
      name,
      enabled: true,
      mode: "require",
      scope,
      alternatives: [{ type: "phrase", value: name }],
      preferenceScore: 0,
    });

    it("accepts only current correctly typed Audiobook entity bindings", async () => {
      expect(
        releaseRestrictionScopeSchema.safeParse({ type: "entity", id: target.resourceRef }).success
      ).toBe(true);
      expect(await repo.scopeBindingExists({ type: "entity", id: target.resourceRef })).toBe(true);
      expect(
        await repo.scopeBindingExists({ type: "entity", id: `audiobook-edition:${ebook}` })
      ).toBe(false);
      await ctx.handle.db
        .updateTable("media_identities")
        .set({ kind: "movie" })
        .where("id", "=", edition)
        .execute();
      expect(await repo.scopeBindingExists({ type: "entity", id: target.resourceRef })).toBe(false);
    });
    it("requires a current Audiobook context even when no rules exist", async () => {
      expect((await repo.effective(target, "profile")).rules).toEqual([]);
      const missing = await repo.effective(
        { ...target, resourceRef: `audiobook-edition:${ebook}` },
        "profile"
      );
      expect(evaluateReleaseRestrictions("Example.AAC", missing.rules).rejections).not.toEqual([]);
      for (const [id, kind] of [
        [edition, "audiobook-edition"],
        [work, "work"],
        [author, "author"],
      ] as const) {
        await ctx.handle.db
          .updateTable("media_identities")
          .set({ kind: "movie" })
          .where("id", "=", id)
          .execute();
        const wrongKind = await repo.effective(target, "profile");
        expect(evaluateReleaseRestrictions("Example.AAC", wrongKind.rules).rejections).not.toEqual(
          []
        );
        await ctx.handle.db
          .updateTable("media_identities")
          .set({ kind })
          .where("id", "=", id)
          .execute();
      }
      expect(await repo.currentIndexedDomains(target.resourceRef)).toEqual(["audiobook"]);
    });
    it("uses current Edition/Work/Author tags and explicit audio rules, never the Book domain", async () => {
      const db = ctx.handle.db;
      for (const [index, ref] of [
        target.resourceRef,
        `book-work:${work}`,
        `author:${author}`,
      ].entries()) {
        await db
          .insertInto("compat_tags")
          .values({ id: index + 1, label: `Tag ${index}`, created_at: nowIso() })
          .execute();
        await db
          .insertInto("resource_tags")
          .values({ resource_ref: ref, tag_id: index + 1, created_at: nowIso() })
          .execute();
      }
      const audio = await repo.create(
        spec("Audio", { type: "domain", id: "audiobook" } as ReleaseRestrictionSpec["scope"])
      );
      const own = await repo.create(spec("Edition", { type: "entity", id: target.resourceRef }));
      const parent = await repo.create(spec("Work", { type: "entity", id: `book-work:${work}` }));
      const tags = [];
      for (const id of [1, 2, 3])
        tags.push(await repo.create(spec(`Tag${id}`, { type: "tag", id: String(id) })));
      await repo.create(spec("BookOnly", { type: "domain", id: "book" }));
      await repo.create(spec("EbookOnly", { type: "entity", id: `book-edition:${ebook}` }));
      const effective = await repo.effective(target, "profile");
      expect(effective.context.domains).toEqual(["audiobook"]);
      expect(effective.context.tagIds).toEqual([1, 2, 3]);
      expect(effective.rules.map((rule) => rule.id).sort()).toEqual(
        [audio.id, own.id, parent.id, ...tags.map((rule) => rule.id)].sort()
      );
      await db.deleteFrom("resource_tags").where("resource_ref", "=", `author:${author}`).execute();
      expect((await repo.effective(target, "profile")).context.tagIds).toEqual([1, 2]);
      const wrong = await repo.effective({ ...target, domain: "book" }, "profile");
      expect(
        evaluateReleaseRestrictions(
          "Audio Edition Work Tag1 Tag2 Tag3",
          wrong.rules
        ).rejections.join(" ")
      ).toContain("domain");
    });
  });
