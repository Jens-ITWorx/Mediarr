import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, type Db } from "@mediarr/database";
import { BookRepository } from "@mediarr/domain";
import { BookMonitoringService } from "@mediarr/books";
import { AcquisitionDelays, AcquisitionOrchestrator, type DelayTarget } from "@mediarr/acquisition";
import { AdapterRegistry, ClientRouter } from "@mediarr/download-clients";
import { SearchPlanner } from "@mediarr/indexers";
import { EventLog } from "@mediarr/jobs";
import { ensureDefaultPolicies, loadDefaultPolicy } from "./policy.js";
import { resumeAcquisitionDelays } from "./acquisition-delays.js";

// Historical rows predate issued ISBN intent witnesses. They are not new admitted writes.
async function seedLegacyDelay(
  db: Db,
  target: DelayTarget,
  policy: Awaited<ReturnType<typeof loadDefaultPolicy>>
) {
  const id = createHash("sha256")
    .update(
      JSON.stringify([
        target.resourceRef,
        target.representationSlotKey ?? target.representationTag ?? "",
      ])
    )
    .digest("hex");
  const now = nowIso();
  await db
    .insertInto("acquisition_delays")
    .values({
      id,
      resource_ref: target.resourceRef,
      book_target_id: null,
      slot_id: null,
      slot_key: target.representationSlotKey ?? null,
      representation_tag: target.representationTag ?? null,
      profile_id: policy.profileId,
      policy_fingerprint: createHash("sha256").update(JSON.stringify(policy)).digest("hex"),
      state: "pending",
      next_at: "2020-01-01T00:00:00.000Z",
      lease_until: null,
      generation: 0,
      attempts: 0,
      reason: "legacy delay fixture",
      correlation_id: "c",
      created_at: now,
      updated_at: now,
    })
    .execute();
  return id;
}

for (const dialect of await testDialects()) {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await dialect.create();
    await ensureDefaultPolicies(ctx.handle.db);
  });
  afterEach(async () => ctx.cleanup());
  const empty = {
    attemptId: null,
    snapshotId: null,
    grabbed: false,
    grabId: null,
    winnerTitle: null,
    reason: "none",
  };
  async function setup(pin = false) {
    const db = ctx.handle.db,
      books = new BookRepository(db),
      monitoring = new BookMonitoringService(db);
    const author = await books.createAuthor({ name: "Delay Author" });
    const work = await books.addWork(author, { title: "Delay Work" });
    const edition = await books.addEdition(work, { kind: "ebook" });
    await monitoring.setTargets(work, [{ format: "epub", ...(pin ? { editionId: edition } : {}) }]);
    const target = (await monitoring.targetsFor(work))[0]!;
    const orchestrator = new AcquisitionOrchestrator({
      db,
      planner: new SearchPlanner(db, () => {
        throw new Error("Delay identity fixture never searches");
      }),
      clientRouter: new ClientRouter(db, new AdapterRegistry()),
      events: new EventLog(db),
      acquisitionCapability: async () => null,
      filesystemWriteCapability: async () => null,
      resolveDownloadOutputPath: async () => null,
      libraryRoots: { movie: "/unused", series: "/unused" },
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
    });
    const resourceRef = pin ? `book-edition:${edition}` : `book-work:${work}`;
    const intent = await orchestrator.captureBookIntent(resourceRef, "epub", target.id, false);
    expect(intent).not.toBeNull();
    return {
      db,
      author,
      work,
      edition,
      target,
      monitoring,
      orchestrator,
      resourceRef,
      intent: intent!,
    };
  }
  describe("Book delayed Hunt identity", () => {
    it("preserves legacy IDs and records distinct exact target IDs", async () => {
      const { db, resourceRef, monitoring, orchestrator, work } = await setup();
      const delays = new AcquisitionDelays(db),
        policy = await loadDefaultPolicy(db);
      await monitoring.setTargets(work, []);
      const adHoc = await orchestrator.captureBookIntent(resourceRef, "epub", null, true);
      expect(adHoc).not.toBeNull();
      const legacy = await delays.defer(
        { resourceRef, representationSlotKey: "epub", representationTag: "epub" },
        policy,
        "2020-01-01T00:00:00.000Z",
        "c",
        "delay window active",
        adHoc!
      );
      expect(legacy).toBe(
        createHash("sha256")
          .update(JSON.stringify([resourceRef, "epub"]))
          .digest("hex")
      );
      await monitoring.setTargets(work, [{ format: "epub" }]);
      const target = (await monitoring.targetsFor(work))[0]!;
      const intent = await orchestrator.captureBookIntent(resourceRef, "epub", target.id, false);
      expect(intent).not.toBeNull();
      const exact = await delays.defer(
        {
          resourceRef,
          representationSlotKey: "epub",
          representationTag: "epub",
          bookTargetId: target.id,
        },
        policy,
        "2020-01-01T00:00:00.000Z",
        "c",
        "delay window active",
        intent!
      );
      expect(exact).not.toBe(legacy);
      expect(
        (
          await db
            .selectFrom("acquisition_delays")
            .selectAll()
            .where("id", "=", exact)
            .executeTakeFirstOrThrow()
        ).book_target_id
      ).toBe(target.id);
    });
    it("does not authorize an Edition delay with an unpinned Work target", async () => {
      const { db, edition } = await setup();
      const policy = await loadDefaultPolicy(db);
      await expect(
        new AcquisitionDelays(db).defer(
          { resourceRef: `book-edition:${edition}`, representationTag: "epub" },
          policy,
          "2020-01-01T00:00:00.000Z",
          "c"
        )
      ).rejects.toMatchObject({ name: "BookIsbnIntentAdmissionError" });
      await seedLegacyDelay(
        db,
        { resourceRef: `book-edition:${edition}`, representationTag: "epub" },
        policy
      );
      const acquire = vi.fn<AcquisitionOrchestrator["acquire"]>(async () => empty);
      await resumeAcquisitionDelays(db, { acquire }, async () => true);
      expect(acquire).not.toHaveBeenCalled();
    });
    it("does not inherit a recreated target after reconstruction", async () => {
      const { db, resourceRef, target, monitoring, work, intent } = await setup();
      await new AcquisitionDelays(db).defer(
        {
          resourceRef,
          representationSlotKey: "epub",
          representationTag: "epub",
          bookTargetId: target.id,
        },
        await loadDefaultPolicy(db),
        "2020-01-01T00:00:00.000Z",
        "c",
        "delay window active",
        intent
      );
      await monitoring.setTargets(work, []);
      await monitoring.setTargets(work, [{ format: "epub" }]);
      expect((await db.selectFrom("book_format_targets").select("id").where("work_identity_id","=",work).executeTakeFirstOrThrow()).id).not.toBe(target.id);
      const acquire = vi.fn<AcquisitionOrchestrator["acquire"]>(async () => empty);
      await resumeAcquisitionDelays(db, { acquire }, async () => true);
      expect(acquire).not.toHaveBeenCalled();
      expect(
        (await db.selectFrom("acquisition_delays").selectAll().executeTakeFirstOrThrow()).state
      ).toBe("cancelled");
    });
    it("rechecks Author monitoring after delayed search", async () => {
      const { db, resourceRef, target, author, intent } = await setup(true);
      await new AcquisitionDelays(db).defer(
        {
          resourceRef,
          representationSlotKey: "epub",
          representationTag: "epub",
          bookTargetId: target.id,
        },
        await loadDefaultPolicy(db),
        "2020-01-01T00:00:00.000Z",
        "c",
        "delay window active",
        intent
      );
      let capturedId: string | null | undefined;
      let initial: boolean | undefined;
      let after: boolean | undefined;
      const acquire = vi.fn<AcquisitionOrchestrator["acquire"]>(async (_ref, _policy, options) => {
        capturedId = options?.bookTargetId;
        initial = await options?.beforeGrab?.();
        await db
          .updateTable("authors")
          .set({ monitored: 0 })
          .where("identity_id", "=", author)
          .execute();
        after = await options?.beforeGrab?.();
        return empty;
      });
      await resumeAcquisitionDelays(db, { acquire }, async () => true);
      expect(acquire).toHaveBeenCalledOnce();
      expect(capturedId).toBe(target.id);
      expect(initial).toBe(true);
      expect(after).toBe(false);
    });
  });
}
