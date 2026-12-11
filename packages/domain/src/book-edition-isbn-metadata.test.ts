import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  lockBookIsbnWrite,
  nowIso,
  sql,
  type Db,
  type JobsTable,
  type GrabsTable,
} from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "./books.js";
import { FileAssetRepository } from "./files.js";
import * as metadata from "./book-edition-metadata.js";

const ISBN = "9780306406157",
  NEXT = "9780765326355";

describe.each(await testDialects())("unused Edition ISBN metadata [$name]", ({ name, create }) => {
  let ctx: TestDbContext, db: Db, workId: string, editionId: string;
  let books: BookRepository;
  const authorize = async (trx: Db) => {
    expect(trx.isTransaction).toBe(true);
  };
  beforeEach(async () => {
    ctx = await create();
    db = ctx.handle.db;
    books = new BookRepository(db);
    workId = await books.addWork(await books.createAuthor({ name: "Synthetic ISBN author" }), {
      title: "Synthetic ISBN Work",
    });
    editionId = await books.addEdition(workId, { kind: "ebook", isbn: ISBN, language: "en" });
  });
  afterEach(async () => {
    await ctx.cleanup();
  });
  const get = () => metadata.getBookEditionIsbnMetadata(db, workId, editionId);
  const save = async (value: unknown, auth = authorize, revision?: string) =>
    metadata.saveBookEditionIsbnMetadata(
      db,
      workId,
      editionId,
      revision ?? (await get()).revision,
      value,
      auth
    );
  const snapshot = async () => ({
    identities: await db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
    authors: await db.selectFrom("authors").selectAll().orderBy("identity_id").execute(),
    works: await db.selectFrom("works").selectAll().orderBy("identity_id").execute(),
    editions: await db.selectFrom("book_editions").selectAll().orderBy("id").execute(),
    aliases: await db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
    fields: await db
      .selectFrom("book_edition_metadata_fields")
      .selectAll()
      .orderBy("edition_id")
      .orderBy("field")
      .execute(),
    targets: await db.selectFrom("book_format_targets").selectAll().orderBy("id").execute(),
    assets: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
    mappings: await db
      .selectFrom("edition_format_assets")
      .selectAll()
      .orderBy("edition_id")
      .execute(),
    jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
    grabs: await db.selectFrom("grabs").selectAll().orderBy("id").execute(),
    delays: await db.selectFrom("acquisition_delays").selectAll().orderBy("id").execute(),
    importPlans: await db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
    importIntents: await db
      .selectFrom("book_import_fulfillments")
      .selectAll()
      .orderBy("plan_id")
      .execute(),
  });
  const unchangedRefusal = async (operation: () => Promise<unknown>) => {
    const before = await snapshot();
    await expect(operation()).rejects.toMatchObject({ statusCode: 409 });
    expect(await snapshot()).toEqual(before);
  };
  async function grab(resourceRef: string | null, status: GrabsTable["status"] = "failed") {
    const id = randomUUID();
    await db
      .insertInto("grabs")
      .values({
        id,
        resource_ref: resourceRef,
        status,
        release_title: "Synthetic retained Book",
        indexer_id: null,
        download_client_id: null,
        external_client_job_id: null,
        grabbed_at: nowIso(),
        completed_at: null,
        import_plan_id: null,
        correlation_id: randomUUID(),
        stall_strikes: null,
        last_progress: null,
        last_progress_at: null,
        failure_reason: "synthetic retained artifact",
        output_path: null,
        representation_slot: "epub",
        representation_slot_id: null,
        representation_slot_key: "epub",
        idempotency_key: null,
      })
      .execute();
    return id;
  }
  async function job(
    type: string,
    payload: unknown,
    status: JobsTable["status"] = "queued",
    resourceRef: string | null = null
  ) {
    const id = randomUUID(),
      now = nowIso();
    await db
      .insertInto("jobs")
      .values({
        id,
        type,
        payload: JSON.stringify(payload),
        status,
        resource_ref: resourceRef,
        priority: 0,
        idempotency_key: null,
        attempt: 0,
        max_attempts: 3,
        backoff_base_ms: 5000,
        run_at: now,
        timeout_ms: null,
        queued_at: now,
        started_at: null,
        finished_at: status === "queued" ? null : now,
        lease_expires_at: null,
        heartbeat_at: null,
        worker_id: null,
        cancel_requested: 0,
        parent_job_id: null,
        progress_current: null,
        progress_total: null,
        progress_unit: null,
        phase: null,
        result: null,
        error: null,
        correlation_id: randomUUID(),
        workload: null,
        waiting_reason: null,
        execution_generation: 0,
      })
      .execute();
    return id;
  }
  it("edits and clears an unused ISBN with an atomic manual mirror and field-specific CAS", async () => {
    const before = await snapshot();
    const nameBefore = await metadata.getBookEditionMetadata(db, workId, editionId);
    const languageBefore = await metadata.getBookEditionLanguageMetadata(db, workId, editionId);
    const initial = await get();
    expect(initial).toMatchObject({
      isbn: ISBN,
      field: { value: ISBN, sourceProvider: null, locked: false },
    });
    const auth = vi.fn(authorize);
    const saved = await save("0-7653-2635-3", auth, initial.revision);
    expect(saved).toMatchObject({
      isbn: "0-7653-2635-3",
      field: { value: "0-7653-2635-3", sourceProvider: "manual", locked: true },
    });
    expect(auth).toHaveBeenCalledTimes(2);
    expect(saved.revision).not.toBe(initial.revision);
    expect(await metadata.getBookEditionMetadata(db, workId, editionId)).toEqual(nameBefore);
    expect(await metadata.getBookEditionLanguageMetadata(db, workId, editionId)).toEqual(
      languageBefore
    );
    const cleared = await save(null, authorize, saved.revision);
    expect(cleared).toMatchObject({
      isbn: null,
      field: { value: null, sourceProvider: "manual", locked: true },
    });
    const after = await snapshot();
    expect(after.fields).toEqual([
      expect.objectContaining({
        field: "isbn",
        value_json: "null",
        source_provider: "manual",
        locked: 1,
      }),
    ]);
    const { editions: _beforeEditions, fields: _beforeFields, ...unaffectedBefore } = before;
    const { editions: _afterEditions, fields: _afterFields, ...unaffectedAfter } = after;
    expect(unaffectedAfter).toEqual(unaffectedBefore);
    expect(after.editions[0]).toEqual({ ...before.editions[0], isbn: null });
  });

  it.each(["editionName", "language"] as const)(
    "takes ISBN arbitration before the descriptive %s Edition/Work locks",
    async (field) => {
      const writes: string[] = [];
      const traced = db.withPlugin({
        transformQuery(args) {
          const node = args.node as unknown as {
            kind: string;
            table?: { table?: { identifier?: { name?: string } } };
          };
          if (node.kind === "UpdateQueryNode" && node.table?.table?.identifier?.name)
            writes.push(node.table.table.identifier.name);
          return args.node;
        },
        async transformResult(args) {
          return args.result;
        },
      });
      if (field === "editionName") {
        const current = await metadata.getBookEditionMetadata(traced, workId, editionId);
        await metadata.saveBookEditionNameMetadata(
          traced,
          workId,
          editionId,
          current.revision,
          "New descriptive name"
        );
      } else {
        const current = await metadata.getBookEditionLanguageMetadata(traced, workId, editionId);
        await metadata.saveBookEditionLanguageMetadata(
          traced,
          workId,
          editionId,
          current.revision,
          "nl",
          authorize
        );
      }
      expect(writes[0], JSON.stringify(writes)).toBe("book_isbn_write_guard");
      expect(writes).toContain("book_editions");
    }
  );
  it("rejects a stale field revision and preserves the same owner's raw ISBN CAS", async () => {
    const initial = await get();
    await save(NEXT, authorize, initial.revision);
    await unchangedRefusal(() => save(null, authorize, initial.revision));
    const current = await get();
    await save("0-7653-2635-3", authorize, current.revision);
    expect((await get()).isbn).toBe("0-7653-2635-3");
  });
  it.each([undefined, "", "9780000000001", "x".repeat(257), 123])(
    "rejects invalid input %j",
    async (value) => {
      const before = await snapshot();
      await expect(save(value)).rejects.toMatchObject({ statusCode: 400 });
      expect(await snapshot()).toEqual(before);
    }
  );
  it("refuses a cross-domain equivalent owner even when its UUID equals this Book Edition", async () => {
    const now = nowIso();
    await db
      .insertInto("media_identities")
      .values({ id: editionId, kind: "audiobook-edition", created_at: now, updated_at: now })
      .execute();
    await db
      .insertInto("audiobook_editions")
      .values({
        identity_id: editionId,
        work_identity_id: workId,
        isbn: "0765326353",
        monitored: 0,
        manual_locks: "[]",
        created_at: now,
        updated_at: now,
      })
      .execute();
    await unchangedRefusal(() => save(NEXT));
  });
  it("refuses any format mapping, including an asset marked missing", async () => {
    const asset = await new FileAssetRepository(db).upsertByPath({
      path: "/synthetic/missing.epub",
      sizeBytes: 1,
    });
    await new FileAssetRepository(db).markMissing(asset.id);
    await books.attachFormatAsset(editionId, asset.id, "epub");
    await unchangedRefusal(() => save(NEXT));
    await unchangedRefusal(() => save(null));
  });
  it("refuses a paused optional target pin", async () => {
    const now = nowIso();
    await db
      .insertInto("book_format_targets")
      .values({
        id: randomUUID(),
        work_identity_id: workId,
        edition_id: editionId,
        format: "epub",
        requirement: "optional",
        monitored: 0,
        state: "wanted",
        fulfilled_asset_id: null,
        last_evaluated_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    await unchangedRefusal(() => save(NEXT));
  });
  async function retainedImport(
    status: "pending" | "completed",
    format: "epub" | "pdf" | "mobi" | "azw3" = "epub",
    targetEdition = editionId
  ) {
    const id = randomUUID(),
      correlationId = randomUUID(),
      now = nowIso();
    await db.transaction().execute(async (trx) => {
      await lockBookIsbnWrite(trx);
      await trx
        .insertInto("import_plans")
        .values({
          id,
          status: "completed",
          correlation_id: correlationId,
          plan: JSON.stringify({
            id,
            correlationId,
            captureTargetIdentity: true,
            files: [
              {
                sourcePath: `/synthetic/incoming/book.${format}`,
                targetPath: `/synthetic/library/book.${format}`,
                sizeBytes: 4,
                sourceQuickHash: "a".repeat(64),
                sourceContentSha256: "b".repeat(64),
                sourceDevice: "1",
                sourceInode: "2",
                sourceType: "file",
                targetDevice: "1",
                strategy: "copy",
                crossDevice: false,
                role: "media",
              },
            ],
            collisions: [],
            requiredBytes: 4,
            targetVolumeRoot: "/synthetic/library",
            volumeReservations: [{ deviceId: "1", volumeRoot: "/synthetic/library", bytes: 4 }],
            minFreeBytes: 0,
            preserveSource: true,
            permissions: { mode: null },
            warnings: [],
          }),
          created_at: now,
          updated_at: now,
          completed_at: now,
          error: null,
          op_count: 0,
        })
        .execute();
      await trx
        .insertInto("book_import_fulfillments")
        .values({
          plan_id: id,
          edition_id: targetEdition,
          format,
          payload: JSON.stringify({ version: 1 }),
          materialized_root: null,
          status,
          file_asset_id: status === "completed" ? randomUUID() : null,
          created_at: now,
          completed_at: status === "completed" ? now : null,
        })
        .execute();
    });
    return id;
  }
  it.each(["epub", "pdf", "mobi", "azw3"] as const)(
    "refuses pending durable %s fulfillment without jobs, grabs, pins or mappings",
    async (format) => {
      await retainedImport("pending", format);
      const before = await snapshot();
      for (const rows of [
        before.jobs,
        before.grabs,
        before.delays,
        before.targets,
        before.assets,
        before.mappings,
      ])
        expect(rows).toEqual([]);
      expect(before.importPlans).toHaveLength(1);
      expect(before.importIntents).toHaveLength(1);
      await unchangedRefusal(() => save(NEXT));
      await unchangedRefusal(() => save(null));
    }
  );
  it("does not treat completed fulfillment history alone as unresolved ISBN work", async () => {
    await retainedImport("completed");
    const before = await snapshot();
    expect((await save(NEXT)).isbn).toBe(NEXT);
    const after = await snapshot();
    expect(after.importPlans).toEqual(before.importPlans);
    expect(after.importIntents).toEqual(before.importIntents);
    expect(after.mappings).toEqual([]);
  });
  it("does not block this unused Edition for another Edition's pending intent", async () => {
    const unrelated = await books.addEdition(workId, { kind: "ebook" });
    await retainedImport("pending", "epub", unrelated);
    const before = await snapshot();
    expect((await save(NEXT)).isbn).toBe(NEXT);
    const after = await snapshot();
    expect(after.importPlans).toEqual(before.importPlans);
    expect(after.importIntents).toEqual(before.importIntents);
  });
  it.each(["book-edition", "book-work"])(
    "refuses retained failed %s acquisition history",
    async (kind) => {
      await grab(`${kind}:${kind === "book-edition" ? editionId : workId}`);
      await unchangedRefusal(() => save(NEXT));
    }
  );
  it("refuses even completed/cancelled durable delay history for the Work", async () => {
    const now = nowIso();
    await db
      .insertInto("acquisition_delays")
      .values({
        id: randomUUID(),
        resource_ref: `book-work:${workId}`,
        book_target_id: null,
        slot_id: null,
        slot_key: "epub",
        representation_tag: "epub",
        profile_id: "synthetic",
        policy_fingerprint: "synthetic",
        state: "cancelled",
        next_at: now,
        lease_until: null,
        generation: 0,
        attempts: 0,
        reason: "retained",
        correlation_id: randomUUID(),
        created_at: now,
        updated_at: now,
      })
      .execute();
    await unchangedRefusal(() => save(NEXT));
  });
  it.each(["queued", "running", "failed", "cancelled"] as const)(
    "refuses a payload-only %s Book acquisition job",
    async (status) => {
      await job(
        "books.acquire",
        { resourceRef: `book-edition:${editionId}`, format: "epub" },
        status
      );
      await unchangedRefusal(() => save(NEXT));
    }
  );
  it("resolves import.grab payload scope instead of relying on jobs.resource_ref", async () => {
    const id = await grab(`book-work:${workId}`);
    await job("import.grab", { grabId: id }, "failed");
    await unchangedRefusal(() => save(NEXT));
  });
  it.each([{ grabId: "missing" }, {}, { resourceRef: "unprovable" }])(
    "refuses unprovable acquisition/import scope %j",
    async (payload) => {
      await job("import.grab", payload);
      await unchangedRefusal(() => save(NEXT));
    }
  );
  it("allows proven unrelated and succeeded jobs without changing them", async () => {
    await job("acquire.search", { resourceRef: `movie:${randomUUID()}` });
    await job("books.acquire", { resourceRef: `book-edition:${editionId}` }, "succeeded");
    const jobs = await db.selectFrom("jobs").selectAll().orderBy("id").execute();
    expect((await save(NEXT)).isbn).toBe(NEXT);
    expect(await db.selectFrom("jobs").selectAll().orderBy("id").execute()).toEqual(jobs);
  });
  it("requires an authorizer and rolls back an authority flip after the writes", async () => {
    const before = await snapshot(),
      revision = (await get()).revision;
    await expect(
      Reflect.apply(metadata.saveBookEditionIsbnMetadata, undefined, [
        db,
        workId,
        editionId,
        revision,
        NEXT,
        undefined,
      ])
    ).rejects.toThrow(/authorization/i);
    let calls = 0;
    const failure = new metadata.BookEditionMetadataError("Authority changed");
    await expect(
      save(
        NEXT,
        async (trx) => {
          await authorize(trx);
          if (++calls === 2) throw failure;
        },
        revision
      )
    ).rejects.toBe(failure);
    expect(calls).toBe(2);
    expect(await snapshot()).toEqual(before);
  });
  it("refuses injected equivalent raw ISBN drift during final authorization", async () => {
    const before = await snapshot();
    let calls = 0;
    await expect(
      save(NEXT, async (trx) => {
        if (++calls !== 2) return;
        await trx
          .updateTable("book_editions")
          .set({ isbn: "0765326353" })
          .where("id", "=", editionId)
          .execute();
        await trx
          .updateTable("book_edition_metadata_fields")
          .set({ value_json: JSON.stringify("0765326353") })
          .where("edition_id", "=", editionId)
          .where("field", "=", "isbn")
          .execute();
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await snapshot()).toEqual(before);
  });
  it("refuses stale same-owner raw ISBN changes during initial authorization", async () => {
    const before = await snapshot();
    let calls = 0;
    await expect(
      save(NEXT, async (trx) => {
        if (++calls === 1)
          await trx
            .updateTable("book_editions")
            .set({ isbn: "0306406152" })
            .where("id", "=", editionId)
            .execute();
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await snapshot()).toEqual(before);
  });
  it("rechecks quiescence after authorization instead of accepting an injected job", async () => {
    const before = await snapshot();
    await expect(
      save(NEXT, async (trx) => {
        const now = nowIso();
        await trx
          .insertInto("book_format_targets")
          .values({
            id: randomUUID(),
            work_identity_id: workId,
            edition_id: editionId,
            format: "pdf",
            requirement: "optional",
            monitored: 0,
            state: "wanted",
            fulfilled_asset_id: null,
            last_evaluated_at: null,
            created_at: now,
            updated_at: now,
          })
          .execute();
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await snapshot()).toEqual(before);
  });
  it("permits a truly unchanged manual ISBN while used, with both authorization checks", async () => {
    const saved = await save(ISBN);
    const asset = await new FileAssetRepository(db).upsertByPath({
      path: "/synthetic/present.epub",
      sizeBytes: 1,
    });
    await books.attachFormatAsset(editionId, asset.id, "epub");
    const before = await snapshot(),
      auth = vi.fn(authorize);
    expect(await save(ISBN, auth, saved.revision)).toEqual(saved);
    expect(auth).toHaveBeenCalledTimes(2);
    expect(await snapshot()).toEqual(before);
  });
  it("refuses a missing guard before invoking authorization", async () => {
    const revision = (await get()).revision;
    await db.deleteFrom("book_isbn_write_guard").execute();
    const auth = vi.fn(authorize);
    await unchangedRefusal(() => save(NEXT, auth, revision));
    expect(auth).not.toHaveBeenCalled();
  });
  it("proves exact ebook, Work and Author kinds rather than trusting the path", async () => {
    await expect(
      metadata.getBookEditionIsbnMetadata(db, randomUUID(), editionId)
    ).rejects.toMatchObject({ statusCode: 409 });
    await db
      .updateTable("book_editions")
      .set({ kind: "print-ref" })
      .where("id", "=", editionId)
      .execute();
    await unchangedRefusal(() => get());
    await db
      .updateTable("book_editions")
      .set({ kind: "ebook" })
      .where("id", "=", editionId)
      .execute();
    await db
      .updateTable("media_identities")
      .set({ kind: "album" })
      .where("id", "=", workId)
      .execute();
    await unchangedRefusal(() => get());
    await db
      .updateTable("media_identities")
      .set({ kind: "work" })
      .where("id", "=", workId)
      .execute();
    const parent = await db
      .selectFrom("works")
      .select("author_identity_id")
      .where("identity_id", "=", workId)
      .executeTakeFirstOrThrow();
    await db
      .updateTable("media_identities")
      .set({ kind: "album" })
      .where("id", "=", parent.author_identity_id)
      .execute();
    await unchangedRefusal(() => get());
  });
  it("accepts proven non-Book import.grab scope without changing its retained grab", async () => {
    const id = await grab(`movie:${randomUUID()}`);
    await job("import.grab", { grabId: id }, "failed");
    const grabs = await db.selectFrom("grabs").selectAll().execute();
    expect((await save(NEXT)).isbn).toBe(NEXT);
    expect(await db.selectFrom("grabs").selectAll().execute()).toEqual(grabs);
  });
  it("refuses oversized structured job evidence without parsing a truncated payload", async () => {
    await job("acquire.search", {
      resourceRef: `movie:${randomUUID()}`,
      padding: "x".repeat(16384),
    });
    await unchangedRefusal(() => save(NEXT));
  });
  it.each(["legacy.book-import", "book.search", "books.search", "books.unknown"])(
    "refuses unknown Book-capable job %s rather than guessing its scope",
    async (type) => {
      await job(type, { resourceRef: `book-edition:${editionId}` }, "cancelled");
      await unchangedRefusal(() => save(NEXT));
    }
  );
  it.each([null, "book-work"])(
    "does not treat Work-only enrichment as ISBN acquisition (%s)",
    async (scope) => {
      await job(
        "books.enrich",
        { workIdentityId: workId },
        "queued",
        scope ? `book-work:${workId}` : null
      );
      const before = await db.selectFrom("jobs").selectAll().execute();
      expect((await save(NEXT)).isbn).toBe(NEXT);
      expect(await db.selectFrom("jobs").selectAll().execute()).toEqual(before);
    }
  );
  it("does not truncate jobs before a later relevant payload-only intent", async () => {
    const id = await job("books.acquire", { resourceRef: `book-work:${workId}` });
    await db.updateTable("jobs").set({ id: "z-relevant" }).where("id", "=", id).execute();
    const template = await db
      .selectFrom("jobs")
      .selectAll()
      .where("id", "=", "z-relevant")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("jobs")
      .values(
        Array.from({ length: 128 }, (_, i) => ({
          ...template,
          id: `a-${String(i).padStart(3, "0")}`,
          type: "acquire.search",
          payload: JSON.stringify({ resourceRef: `movie:${randomUUID()}` }),
        }))
      )
      .execute();
    await unchangedRefusal(() => save(NEXT));
  });
  it.each(["book_editions", "book_edition_metadata_fields"] as const)(
    "rolls back canonical and manual writes when %s rejects",
    async (table) => {
      if (name === "sqlite") {
        await sql
          .raw(
            `create trigger isbn_metadata_failure before ${table === "book_editions" ? "update of isbn" : "insert"} on ${table} begin select raise(abort, 'synthetic ISBN write failure'); end`
          )
          .execute(db);
      } else {
        await sql
          .raw(
            "create function isbn_metadata_failure() returns trigger language plpgsql as $$ begin raise exception 'synthetic ISBN write failure'; end $$"
          )
          .execute(db);
        await sql
          .raw(
            `create trigger isbn_metadata_failure before ${table === "book_editions" ? "update of isbn" : "insert"} on ${table} for each row execute function isbn_metadata_failure()`
          )
          .execute(db);
      }
      const before = await snapshot();
      await expect(save(NEXT)).rejects.toThrow(/synthetic ISBN write failure/);
      expect(await snapshot()).toEqual(before);
    }
  );
  it("reviews invalid/duplicate legacy ISBNs without gating name or language edits", async () => {
    const sibling = await books.addEdition(workId, { kind: "ebook" });
    await db.updateTable("book_editions").set({ isbn: ISBN }).where("id", "=", sibling).execute();
    await unchangedRefusal(() => save(NEXT));
    await db
      .updateTable("book_editions")
      .set({ isbn: "legacy invalid" })
      .where("id", "=", editionId)
      .execute();
    await unchangedRefusal(() => get());
    const currentName = await metadata.getBookEditionMetadata(db, workId, editionId);
    expect(
      (
        await metadata.saveBookEditionNameMetadata(
          db,
          workId,
          editionId,
          currentName.revision,
          "Still editable"
        )
      ).editionName
    ).toBe("Still editable");
    const currentLanguage = await metadata.getBookEditionLanguageMetadata(db, workId, editionId);
    expect(
      (
        await metadata.saveBookEditionLanguageMetadata(
          db,
          workId,
          editionId,
          currentLanguage.revision,
          "nl",
          authorize
        )
      ).language
    ).toBe("nl");
  });
  it("does not let unrelated corrupt ISBN evidence invalidate name/language witnesses", async () => {
    const beforeName = await metadata.getBookEditionMetadata(db, workId, editionId);
    const beforeLanguage = await metadata.getBookEditionLanguageMetadata(db, workId, editionId);
    const now = nowIso();
    await db
      .insertInto("book_edition_metadata_fields")
      .values({
        edition_id: editionId,
        field: "isbn",
        value_json: "not JSON",
        source_provider: "legacy",
        locked: 0,
        locked_at: now,
        updated_at: now,
      })
      .execute();
    expect(await metadata.getBookEditionMetadata(db, workId, editionId)).toEqual(beforeName);
    expect(await metadata.getBookEditionLanguageMetadata(db, workId, editionId)).toEqual(
      beforeLanguage
    );
    await unchangedRefusal(() => get());
  });
});
