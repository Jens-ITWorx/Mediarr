import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import {
  BookRepository,
  MovieRepository,
  RepresentationProfileRepository,
  resolveVideoSlot,
  RootFolderRepository,
  type RepresentationSlot,
} from "@mediarr/domain";
import { ListPreviewService, ListSyncEngine, TombstoneService } from "@mediarr/metadata";
import { materializeListSource } from "./listMaterialization.js";

let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});
async function source(domain = "movie", monitorMode = "all", filters = {}) {
  return new ListSyncEngine(ctx.handle.db).createSource({
    name: `Fixture list ${randomUUID()}`,
    kind: "url",
    domain,
    monitorMode,
    filters,
  });
}
async function snapshot(sourceId: string, title: string, year: number | null = 2026, key = title) {
  const id = randomUUID();
  await ctx.handle.db
    .insertInto("list_items")
    .values({
      id,
      source_id: sourceId,
      external_key: key,
      title,
      year,
      resolved_identity_id: null,
      first_seen_at: nowIso(),
      last_seen_at: nowIso(),
      absent_since: null,
    })
    .execute();
  return id;
}

describe("durable list snapshot materialization", () => {
  it("adds old unresolved snapshots and retries idempotently across repeated and concurrent sources", async () => {
    const first = await source();
    const second = await source();
    await snapshot(first, "Arrival", 2016);
    await snapshot(second, "Arrival", 2016);
    const results = await Promise.all([
      materializeListSource(ctx.handle.db, first),
      materializeListSource(ctx.handle.db, second),
    ]);
    expect(results.reduce((n, result) => n + result.added, 0)).toBe(1);
    const repeat = await materializeListSource(ctx.handle.db, first);
    expect(repeat.added).toBe(0);
    expect(repeat.existing).toBe(1);
    const movies = await ctx.handle.db.selectFrom("movies").selectAll().execute();
    expect(movies).toHaveLength(1);
    const items = await ctx.handle.db
      .selectFrom("list_items")
      .select(["resolved_identity_id"])
      .execute();
    expect(items.every((item) => item.resolved_identity_id === movies[0]!.identity_id)).toBe(true);
    expect(
      await ctx.handle.db
        .selectFrom("external_aliases")
        .selectAll()
        .where("provider", "=", "import-list")
        .execute()
    ).toHaveLength(2);
  });
  it("rechecks filters, exclusions and deliberate tombstones before adding", async () => {
    const id = await source("movie", "all", { minYear: 2020 });
    await snapshot(id, "Old", 2010);
    await snapshot(id, "Unknown year", null);
    await snapshot(id, "Deleted", 2026);
    await snapshot(id, "Excluded", 2026);
    await snapshot(id, "Allowed", 2026);
    await new TombstoneService(ctx.handle.db).record({
      title: "Deleted",
      reason: "manually_deleted",
    });
    await ctx.handle.db
      .insertInto("list_exclusions")
      .values({
        id: randomUUID(),
        source_id: id,
        external_key: "Excluded",
        title: "Excluded",
        year: null,
        reason: "operator",
        created_at: nowIso(),
        created_by: null,
      })
      .execute();
    const result = await materializeListSource(ctx.handle.db, id);
    expect(result.added).toBe(1);
    expect(result.skipped).toBe(4);
    expect(
      (await ctx.handle.db.selectFrom("movies").select(["title"]).execute()).map((row) => row.title)
    ).toEqual(["Allowed"]);
  });
  it("honors none and future-only monitoring without overriding existing monitoring", async () => {
    const none = await source("series", "none");
    await snapshot(none, "Unmonitored series");
    await materializeListSource(ctx.handle.db, none);
    expect(
      (await ctx.handle.db.selectFrom("series").select(["monitored"]).executeTakeFirstOrThrow())
        .monitored
    ).toBe(0);
    const future = await source("movie", "future-only");
    await snapshot(future, "Past", new Date().getUTCFullYear() - 1);
    await snapshot(future, "Future", new Date().getUTCFullYear() + 1);
    expect((await materializeListSource(ctx.handle.db, future)).added).toBe(1);
  });
  it("does not attach ambiguous names or cross-domain snapshot references", async () => {
    const id = await source();
    await new MovieRepository(ctx.handle.db).create({ title: "Duplicate", year: 2026 });
    await new MovieRepository(ctx.handle.db).create({ title: "Duplicate", year: 2026 });
    await snapshot(id, "Duplicate");
    const book = await new BookRepository(ctx.handle.db).createAuthor({ name: "Real author" });
    const corrupt = await snapshot(id, "Wrong domain");
    await ctx.handle.db
      .updateTable("list_items")
      .set({ resolved_identity_id: book })
      .where("id", "=", corrupt)
      .execute();
    const result = await materializeListSource(ctx.handle.db, id);
    expect(result.added).toBe(0);
    expect(result.errors).toHaveLength(2);
  });
  it("requires real author evidence for new books and can materialize an explicitly resolved author", async () => {
    const id = await source("book", "none");
    await snapshot(id, "Book without author");
    const blocked = await materializeListSource(ctx.handle.db, id);
    expect(blocked.errors[0]).toContain("AUTHOR_REQUIRED");
    expect(await ctx.handle.db.selectFrom("authors").selectAll().execute()).toHaveLength(0);
    const authorId = await new BookRepository(ctx.handle.db).createAuthor({
      name: "Verified Author",
    });
    const resolved = await materializeListSource(ctx.handle.db, id, {
      resolveBookAuthor: async () => authorId,
    });
    expect(resolved.added).toBe(1);
    const work = await ctx.handle.db.selectFrom("works").selectAll().executeTakeFirstOrThrow();
    expect(work.author_identity_id).toBe(authorId);
    expect(work.monitored).toBe(0);
  });
  it("requires review after a linked title changes, preserves identity, and respects later removal", async () => {
    const id = await source();
    const movieId = await new MovieRepository(ctx.handle.db).create({
      title: "Original name",
      year: 2026,
      monitored: false,
    });
    const itemId = await snapshot(id, "Original name");
    expect((await materializeListSource(ctx.handle.db, id)).monitored).toBe(1);
    await ctx.handle.db
      .updateTable("movies")
      .set({ title: "Operator corrected name", monitored: 0 })
      .where("identity_id", "=", movieId)
      .execute();
    const renamed = await materializeListSource(ctx.handle.db, id);
    expect(renamed.monitored).toBe(0);
    expect(renamed.errors[0]).toContain("IDENTITY_CONFLICT");
    expect(await ctx.handle.db.selectFrom("movies").selectAll().execute()).toHaveLength(1);
    await new TombstoneService(ctx.handle.db).record({
      title: "Different provider name",
      identityId: movieId,
      reason: "manually_deleted",
    });
    await ctx.handle.db
      .updateTable("movies")
      .set({ monitored: 0 })
      .where("identity_id", "=", movieId)
      .execute();
    const removed = await materializeListSource(ctx.handle.db, id);
    expect(removed.skipped).toBe(1);
    expect(removed.items[0]!.reason).toContain("TOMBSTONED");
    expect(
      (
        await ctx.handle.db
          .selectFrom("list_items")
          .select(["resolved_identity_id"])
          .where("id", "=", itemId)
          .executeTakeFirstOrThrow()
      ).resolved_identity_id
    ).toBe(movieId);
  });

  it("resolves repeated titles within one snapshot against earlier writes without duplicate identities", async () => {
    const id = await source("movie", "none");
    await snapshot(id, "Same snapshot movie", 2026, "first");
    await snapshot(id, "Same snapshot movie", 2026, "second");
    expect(await materializeListSource(ctx.handle.db, id)).toMatchObject({
      added: 1,
      existing: 1,
      errors: [],
    });
    await ctx.handle.db
      .updateTable("list_sources")
      .set({ monitor_mode: "all" })
      .where("id", "=", id)
      .execute();
    expect(await materializeListSource(ctx.handle.db, id)).toMatchObject({
      monitored: 1,
      existing: 1,
      added: 0,
      errors: [],
    });
    expect(await ctx.handle.db.selectFrom("movies").selectAll().execute()).toHaveLength(1);
  });

  it("commits default book targets atomically and preserves them when a none policy becomes all", async () => {
    const id = await source("book", "none");
    await snapshot(id, "Atomic book");
    const authorId = await new BookRepository(ctx.handle.db).createAuthor({
      name: "Atomic Author",
    });
    const options = { resolveBookAuthor: async () => authorId };
    await ctx.handle.db
      .updateTable("list_sources")
      .set({ tags: "{invalid" })
      .where("id", "=", id)
      .execute();
    await expect(materializeListSource(ctx.handle.db, id, options)).rejects.toThrow();
    expect(await ctx.handle.db.selectFrom("works").selectAll().execute()).toHaveLength(0);
    expect(
      await ctx.handle.db.selectFrom("book_format_targets").selectAll().execute()
    ).toHaveLength(0);
    await ctx.handle.db
      .updateTable("list_sources")
      .set({ tags: "[]" })
      .where("id", "=", id)
      .execute();
    expect((await materializeListSource(ctx.handle.db, id, options)).added).toBe(1);
    const targets = await ctx.handle.db.selectFrom("book_format_targets").selectAll().execute();
    expect(targets).toMatchObject([{ format: "epub", monitored: 1, state: "wanted" }]);
    expect(
      (await ctx.handle.db.selectFrom("works").selectAll().executeTakeFirstOrThrow()).monitored
    ).toBe(0);
    await ctx.handle.db
      .updateTable("list_sources")
      .set({ monitor_mode: "all" })
      .where("id", "=", id)
      .execute();
    expect((await materializeListSource(ctx.handle.db, id, options)).monitored).toBe(1);
    expect(await ctx.handle.db.selectFrom("book_format_targets").selectAll().execute()).toEqual(
      targets
    );
  });

  it("ignores absent snapshots and never applies a paused source", async () => {
    const id = await source();
    const itemId = await snapshot(id, "Absent movie");
    await ctx.handle.db
      .updateTable("list_items")
      .set({ absent_since: nowIso() })
      .where("id", "=", itemId)
      .execute();
    expect((await materializeListSource(ctx.handle.db, id)).items).toHaveLength(0);
    await snapshot(id, "Paused movie");
    await ctx.handle.db
      .updateTable("list_sources")
      .set({ enabled: 0 })
      .where("id", "=", id)
      .execute();
    expect((await materializeListSource(ctx.handle.db, id)).errors[0]).toContain("paused");
    expect(await ctx.handle.db.selectFrom("movies").selectAll().execute()).toHaveLength(0);
  });

  it("never calls the author provider for filtered or tombstoned books", async () => {
    const id = await source("book", "all", { minYear: 2020 });
    await snapshot(id, "Too old", 2010);
    await snapshot(id, "Removed book", 2026);
    await new TombstoneService(ctx.handle.db).record({
      title: "Removed book",
      reason: "manually_deleted",
    });
    let calls = 0;
    const result = await materializeListSource(ctx.handle.db, id, {
      resolveBookAuthor: async () => {
        calls++;
        return null;
      },
    });
    expect(calls).toBe(0);
    expect(result.skipped).toBe(2);
  });

  it("rotates a durable lookup budget so fifty ambiguous books cannot starve later resolvable books", async () => {
    const id = await source("book");
    // the lookup budget is under test here, not ST062's per-run addition limit (default 25)
    await ctx.handle.db
      .updateTable("list_sources")
      .set({ max_additions_per_run: 1000 })
      .where("id", "=", id)
      .execute();
    for (let index = 0; index < 80; index++) await snapshot(id, `Rotation book ${index}`);
    const ordered = await ctx.handle.db
      .selectFrom("list_items")
      .select(["id", "external_key"])
      .where("source_id", "=", id)
      .orderBy("id")
      .execute();
    const resolvable = new Set(ordered.slice(50).map((item) => item.external_key));
    const authorId = await new BookRepository(ctx.handle.db).createAuthor({
      name: "Rotation Author",
    });
    let calls = 0;
    const resolveBookAuthor = async (item: { externalKey: string }) => {
      calls++;
      return resolvable.has(item.externalKey) ? authorId : null;
    };
    expect((await materializeListSource(ctx.handle.db, id, { resolveBookAuthor })).added).toBe(0);
    expect(calls).toBe(50);
    expect(
      await ctx.handle.db
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", `internal.list-author-cursor:${id}`)
        .executeTakeFirstOrThrow()
    ).toEqual({ value: ordered[49]!.id });
    // A fresh invocation uses persisted state, including after a worker restart.
    expect((await materializeListSource(ctx.handle.db, id, { resolveBookAuthor })).added).toBe(30);
    expect(calls).toBe(100);
    expect(await ctx.handle.db.selectFrom("works").selectAll().execute()).toHaveLength(30);
  });

  it("advances a cancelled lookup batch and releases database locks before calling the provider", async () => {
    const id = await source("book");
    for (let index = 0; index < 51; index++) await snapshot(id, `Cancelled rotation ${index}`);
    const ordered = await ctx.handle.db
      .selectFrom("list_items")
      .select(["external_key"])
      .where("source_id", "=", id)
      .orderBy("id")
      .execute();
    const controller = new AbortController();
    await expect(
      materializeListSource(ctx.handle.db, id, {
        signal: controller.signal,
        resolveBookAuthor: async () => {
          // This separate transaction would block if source/global DB locks spanned provider I/O.
          await ctx.handle.db.transaction().execute(async (trx) => {
            await trx
              .updateTable("list_sources")
              .set({ name: "Source edited during lookup" })
              .where("id", "=", id)
              .execute();
          });
          controller.abort(new Error("operator cancelled lookup"));
          return null;
        },
      })
    ).rejects.toThrow("operator cancelled lookup");
    expect(await ctx.handle.db.selectFrom("works").selectAll().execute()).toHaveLength(0);
    const attempted: string[] = [];
    await materializeListSource(ctx.handle.db, id, {
      resolveBookAuthor: async (item) => {
        attempted.push(item.externalKey);
        return null;
      },
    });
    expect(attempted).toHaveLength(50);
    expect(attempted[0]).toBe(ordered[50]!.external_key);
  });

  it("refuses author evidence if its canonical name changes before materialization", async () => {
    const id = await source("book");
    await snapshot(id, "First identity check");
    await snapshot(id, "Second identity check");
    const authorId = await new BookRepository(ctx.handle.db).createAuthor({
      name: "Originally resolved author",
    });
    let calls = 0;
    const result = await materializeListSource(ctx.handle.db, id, {
      resolveBookAuthor: async () => {
        if (++calls === 1) return authorId;
        await ctx.handle.db
          .updateTable("authors")
          .set({ name: "Different author identity" })
          .where("identity_id", "=", authorId)
          .execute();
        return null;
      },
    });
    expect(result.added).toBe(0);
    expect(result.errors).toHaveLength(2);
    expect(await ctx.handle.db.selectFrom("works").selectAll().execute()).toHaveLength(0);
  });

  it("rolls back the whole materialization if persisted configuration is invalid", async () => {
    const id = await source();
    await snapshot(id, "No partial add");
    await ctx.handle.db
      .updateTable("list_sources")
      .set({ tags: "{broken" })
      .where("id", "=", id)
      .execute();
    await expect(materializeListSource(ctx.handle.db, id)).rejects.toThrow();
    expect(await ctx.handle.db.selectFrom("movies").selectAll().execute()).toHaveLength(0);
    expect(
      (
        await ctx.handle.db
          .selectFrom("list_items")
          .select(["resolved_identity_id"])
          .executeTakeFirstOrThrow()
      ).resolved_identity_id
    ).toBeNull();
  });
});

describe("ST062 per-run addition limit", () => {
  it("adds at most the limit per run and keeps the rest for the next run", async () => {
    const id = await source();
    await ctx.handle.db
      .updateTable("list_sources")
      .set({ max_additions_per_run: 2 })
      .where("id", "=", id)
      .execute();
    for (const title of ["Alpha", "Bravo", "Charlie"]) await snapshot(id, title);
    const firstRun = await materializeListSource(ctx.handle.db, id);
    expect(firstRun.added).toBe(2);
    expect(firstRun.held).toBe(1);
    const nextRun = await materializeListSource(ctx.handle.db, id);
    expect(nextRun.added).toBe(1);
    expect(nextRun.held).toBe(0);
    expect(await ctx.handle.db.selectFrom("movies").selectAll().execute()).toHaveLength(3);
  });
});

describe("a list's own folder and quality profile", () => {
  const slot = (overrides: Partial<RepresentationSlot> = {}): RepresentationSlot => ({
    key: "default",
    label: "Standard",
    qualityProfileId: null,
    rootFolderId: null,
    clientTag: null,
    required: true,
    ...overrides,
  });
  async function quality(name: string) {
    const id = randomUUID();
    await ctx.handle.db
      .insertInto("quality_profiles")
      .values({
        id,
        name,
        items: '["WEBDL-1080p"]',
        cutoff: "WEBDL-1080p",
        upgrades_allowed: 1,
        min_format_score: 0,
        cutoff_format_score: null,
        format_scores: "{}",
        size_limits: "{}",
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    return id;
  }
  const folder = (domain: string, label: string) =>
    new RootFolderRepository(ctx.handle.db).create({ domain, label, path: `/media/${domain}/${label}` });
  const setups = () => new RepresentationProfileRepository(ctx.handle.db);
  const route = (id: string, targetRoot: string | null, qualityProfileId: string | null = null) =>
    ctx.handle.db
      .updateTable("list_sources")
      .set({ target_root: targetRoot, quality_profile_id: qualityProfileId })
      .where("id", "=", id)
      .execute();
  /** What acquisition would use for this title, not merely what was stored on it. */
  async function effective(domain: "movie" | "series", title: string) {
    const row = await ctx.handle.db
      .selectFrom(domain === "movie" ? "movies" : "series")
      .select(["identity_id", "representation_profile_id"])
      .where("title", "=", title)
      .executeTakeFirstOrThrow();
    const profile = (await setups().resolveForItem(domain, row.representation_profile_id))!;
    const main = await resolveVideoSlot(
      ctx.handle.db,
      { domain, id: row.identity_id },
      profile,
      profile.slots[0]!.key
    );
    return {
      setupId: row.representation_profile_id,
      slots: profile.slots.length,
      quality: main.slot.qualityProfileId,
      folder: main.roots.placementRootFolderId,
    };
  }

  it.each(["movie", "series"] as const)(
    "gives an added %s both and leaves an existing title alone",
    async (domain) => {
      const main = await folder(domain, "Main");
      const kids = await folder(domain, "Kids");
      const hd = await quality("HD-1080p");
      await setups().create({
        name: "Default",
        domain,
        isDefault: true,
        slots: [slot({ rootFolderId: main })],
      });
      const plain = await source(domain, "none");
      await snapshot(plain, "Already here");
      await materializeListSource(ctx.handle.db, plain);

      const id = await source(domain);
      await route(id, kids, hd);
      await snapshot(id, "Already here");
      await snapshot(id, "New title");
      expect(await materializeListSource(ctx.handle.db, id)).toMatchObject({
        added: 1,
        monitored: 1,
        errors: [],
      });
      expect(await effective(domain, "New title")).toMatchObject({ quality: hd, folder: kids });
      expect(await effective(domain, "Already here")).toEqual({
        setupId: null,
        slots: 1,
        quality: null,
        folder: main,
      });

      await snapshot(id, "Next run");
      expect((await materializeListSource(ctx.handle.db, id)).added).toBe(1);
      expect((await effective(domain, "Next run")).setupId).toBe(
        (await effective(domain, "New title")).setupId
      );
      expect((await setups().list(domain)).map((setup) => setup.name)).toEqual([
        "Default",
        "Import list · HD-1080p · Kids",
      ]);
    }
  );

  it("keeps the default for whatever the list leaves empty", async () => {
    const main = await folder("movie", "Main");
    const kids = await folder("movie", "Kids");
    const standard = await quality("Standard");
    const hd = await quality("HD-1080p");
    await setups().create({
      name: "Default",
      domain: "movie",
      isDefault: true,
      slots: [slot({ rootFolderId: main, qualityProfileId: standard })],
    });
    const none = await source();
    const onlyFolder = await source();
    const onlyProfile = await source();
    await route(onlyFolder, kids);
    await route(onlyProfile, null, hd);
    await snapshot(none, "Neither");
    await snapshot(onlyFolder, "Folder only");
    await snapshot(onlyProfile, "Profile only");
    for (const id of [none, onlyFolder, onlyProfile])
      expect((await materializeListSource(ctx.handle.db, id)).added).toBe(1);
    expect(await effective("movie", "Neither")).toMatchObject({ setupId: null, folder: main });
    expect(await effective("movie", "Folder only")).toMatchObject({ quality: standard, folder: kids });
    expect(await effective("movie", "Profile only")).toMatchObject({ quality: hd, folder: main });
  });

  it("reuses a setup that already has this profile and folder", async () => {
    const main = await folder("movie", "Main");
    const hd = await quality("HD-1080p");
    await setups().create({
      name: "Default",
      domain: "movie",
      isDefault: true,
      slots: [slot({ rootFolderId: main })],
    });
    const imported = await setups().create({
      name: "Arr radarr 4 movie",
      domain: "movie",
      slots: [slot({ rootFolderId: main, qualityProfileId: hd, clientTag: "seedbox" })],
    });
    const id = await source();
    await route(id, null, hd);
    await snapshot(id, "New title");
    await materializeListSource(ctx.handle.db, id);
    expect((await effective("movie", "New title")).setupId).toBe(imported);
    expect(await setups().list("movie")).toHaveLength(2);
  });

  it("never picks a setup whose retention rule the list did not ask for", async () => {
    const main = await folder("movie", "Main");
    const hd = await quality("HD-1080p");
    const managed = await setups().create({
      name: "Watch and clean up",
      domain: "movie",
      slots: [
        slot({
          rootFolderId: main,
          qualityProfileId: hd,
          lifecycle: {
            subtitlesEnabled: true,
            subtitleProfileId: null,
            publishToMediaServer: true,
            publishToTdarr: true,
            retention: { mode: "managed", minimumAgeDays: 1 },
          },
        }),
      ],
    });
    const id = await source();
    await route(id, main, hd);
    await snapshot(id, "New title");
    await materializeListSource(ctx.handle.db, id);
    const added = await effective("movie", "New title");
    expect(added).toMatchObject({ quality: hd, folder: main });
    expect(added.setupId).not.toBe(managed);
  });

  it("gives one version in the chosen profile when the default keeps several", async () => {
    const hdRoot = await folder("movie", "HD");
    const uhdRoot = await folder("movie", "UHD");
    const kids = await folder("movie", "Kids");
    const hd = await quality("HD-1080p");
    await setups().create({
      name: "HD and UHD",
      domain: "movie",
      isDefault: true,
      slots: [
        slot({ key: "1080p", rootFolderId: hdRoot }),
        slot({ key: "2160p", rootFolderId: uhdRoot }),
      ],
    });
    const withProfile = await source();
    const folderOnly = await source();
    await route(withProfile, null, hd);
    await route(folderOnly, kids);
    await snapshot(withProfile, "One version");
    await snapshot(folderOnly, "Both versions");
    await materializeListSource(ctx.handle.db, withProfile);
    await materializeListSource(ctx.handle.db, folderOnly);
    expect(await effective("movie", "One version")).toMatchObject({
      slots: 1,
      quality: hd,
      folder: hdRoot,
    });
    const both = await effective("movie", "Both versions");
    expect(both).toMatchObject({ slots: 2, folder: kids });
    expect((await setups().get(both.setupId!))!.slots[1]!.rootFolderId).toBe(uhdRoot);
  });

  it.each(["folder", "profile"] as const)(
    "keeps new titles out while its %s is gone, and adds them once it is fixed",
    async (missing) => {
      const kids = await folder("movie", "Kids");
      const existing = await new MovieRepository(ctx.handle.db).create({
        title: "Already here",
        year: 2026,
        monitored: false,
      });
      const id = await source();
      if (missing === "folder") {
        await route(id, kids);
        await new RootFolderRepository(ctx.handle.db).remove(kids);
      } else await route(id, null, randomUUID());
      await snapshot(id, "Already here");
      await snapshot(id, "New one");
      await snapshot(id, "New two");
      const reason =
        missing === "folder"
          ? "The folder chosen for this list is not a registered library folder for this media type."
          : "The quality profile chosen for this list no longer exists.";

      const list = await ctx.handle.db
        .selectFrom("list_sources")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      const preview = await new ListPreviewService(ctx.handle.db).evaluate(list, [
        { externalKey: "New one", title: "New one", year: 2026 },
      ]);
      expect(preview.items[0]).toMatchObject({ disposition: "POLICY_REJECTED", reason });

      const held = await materializeListSource(ctx.handle.db, id);
      expect(held).toMatchObject({ added: 0, monitored: 1, skipped: 2, held: 0, errors: [reason] });
      expect(held.items.filter((item) => item.status === "skipped").map((item) => item.reason)).toEqual(
        [`POLICY_REJECTED: ${reason}`, `POLICY_REJECTED: ${reason}`]
      );
      expect(
        (await ctx.handle.db.selectFrom("movies").select("identity_id").execute()).map(
          (row) => row.identity_id
        )
      ).toEqual([existing]);

      await route(id, null);
      expect(await materializeListSource(ctx.handle.db, id)).toMatchObject({ added: 2, errors: [] });
    }
  );

  it("puts the profile of a book list on the wanted format", async () => {
    const profile = await quality("Books");
    const authorId = await new BookRepository(ctx.handle.db).createAuthor({ name: "An Author" });
    const id = await source("book");
    await route(id, null, profile);
    await snapshot(id, "A book");
    const result = await materializeListSource(ctx.handle.db, id, {
      resolveBookAuthor: async () => authorId,
    });
    expect(result).toMatchObject({ added: 1, errors: [] });
    expect(
      await ctx.handle.db
        .selectFrom("book_format_targets")
        .select(["format", "quality_profile_id"])
        .execute()
    ).toEqual([{ format: "epub", quality_profile_id: profile }]);
  });
});
