import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { addBlocklistEntry, blockedReleaseTitles, listBlocklist } from "./blocklist.js";

/** Audit A3 — only content failures blocklist a release; intent/reconciliation outcomes never do. */
for (const dialect of await testDialects()) {
  describe(`blocklist failure reasons [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    const failed = async (
      resourceRef: string,
      title: string,
      reason: string | null,
      status = "failed"
    ) =>
      ctx.handle.db
        .insertInto("grabs")
        .values({
          id: randomUUID(),
          release_title: title,
          resource_ref: resourceRef,
          indexer_id: null,
          download_client_id: null,
          external_client_job_id: null,
          status: status as "failed",
          grabbed_at: nowIso(),
          completed_at: nowIso(),
          import_plan_id: null,
          correlation_id: randomUUID(),
          stall_strikes: 0,
          last_progress: null,
          last_progress_at: null,
          failure_reason: reason,
          output_path: null,
          representation_slot: null,
          representation_slot_id: null,
          representation_slot_key: null,
          idempotency_key: randomUUID(),
        })
        .execute();

    it("blocks content failures and never intent/reconciliation/suppression outcomes", async () => {
      const ref = `movie:${randomUUID()}`;
      await failed(ref, "Content.ClientReported", "client_reported_failure: disk error in torrent");
      await failed(ref, "Content.Rejected", "client_rejected: invalid torrent");
      await failed(ref, "Content.Stalled", "stalled");
      await failed(
        ref,
        "Content.Import",
        "import_failure: no media files at client-reported output path"
      );
      await failed(ref, "Legacy.NoReason", null);
      await failed(ref, "Intent.Unconfirmed", "intent_unconfirmed");
      await failed(ref, "Intent.ProvenAbsent", "proven_absent_by_external_id");
      await failed(ref, "Client.JobMissing", "client_job_missing");
      await failed(ref, "Mode.Suppressed", "dispatch_suppressed_by_mode", "abandoned");

      const expected = new Set([
        "Content.ClientReported",
        "Content.Rejected",
        "Content.Stalled",
        "Content.Import",
        "Legacy.NoReason",
      ]);
      expect(await blockedReleaseTitles(ctx.handle.db, ref)).toEqual(expected);
      const listed = await listBlocklist(ctx.handle.db, { resourceRef: ref });
      expect(listed.total).toBe(expected.size);
      expect(new Set(listed.entries.map((entry) => entry.releaseTitle))).toEqual(expected);
    });

    it("finds entries by release title and by source (OP087)", async () => {
      const ref = `movie:${randomUUID()}`;
      await failed(ref, "Dune.2021.1080p.WEB", "stalled");
      await failed(ref, "Arrival.2016.720p_Rip", "stalled");
      await ctx.handle.db
        .insertInto("release_blocklist")
        .values({
          id: randomUUID(),
          source: "manual",
          resource_ref: ref,
          release_title: "Dune.2021.2160p.REMUX",
          grab_id: null,
          reason: "fake",
          created_at: nowIso(),
          created_by: null,
          removed_at: null,
        } as never)
        .execute();
      const byText = await listBlocklist(ctx.handle.db, { resourceRef: ref, q: "dune" });
      expect(byText.total).toBe(2);
      const manualOnly = await listBlocklist(ctx.handle.db, { resourceRef: ref, q: "DUNE", source: "manual" });
      expect(manualOnly.entries.map((entry) => entry.releaseTitle)).toEqual(["Dune.2021.2160p.REMUX"]);
      const failedOnly = await listBlocklist(ctx.handle.db, { resourceRef: ref, source: "failed_grab" });
      expect(failedOnly.total).toBe(2);
      // like wildcards in the search text match literally
      expect((await listBlocklist(ctx.handle.db, { resourceRef: ref, q: "720p_" })).total).toBe(1);
      expect((await listBlocklist(ctx.handle.db, { resourceRef: ref, q: "%" })).total).toBe(0);
    });

    it("lists only blocks recorded before a cut-off (OP091)", async () => {
      const ref = `movie:${randomUUID()}`;
      await failed(ref, "Recent.Release", "stalled");
      await ctx.handle.db
        .insertInto("release_blocklist")
        .values({
          id: randomUUID(),
          source: "manual",
          resource_ref: ref,
          release_title: "Ancient.Release",
          grab_id: null,
          reason: "fake",
          created_at: "2023-01-01T00:00:00.000Z",
          created_by: null,
          removed_at: null,
        } as never)
        .execute();
      const old = await listBlocklist(ctx.handle.db, { resourceRef: ref, before: "2025-01-01T00:00:00.000Z" });
      expect(old.entries.map((entry) => entry.releaseTitle)).toEqual(["Ancient.Release"]);
      expect(old.total).toBe(1);
      expect((await listBlocklist(ctx.handle.db, { resourceRef: ref })).total).toBe(2);
    });

    it("lets a temporary block lapse and be renewed (OP088)", async () => {
      const ref = `movie:${randomUUID()}`;
      const first = await addBlocklistEntry(ctx.handle.db, { resourceRef: ref, releaseTitle: "Temp.Release", expiresInDays: 30 });
      expect(first.created).toBe(true);
      expect(await blockedReleaseTitles(ctx.handle.db, ref)).toEqual(new Set(["Temp.Release"]));
      const listed = await listBlocklist(ctx.handle.db, { resourceRef: ref });
      expect(Date.parse(listed.entries[0]!.expiresAt!) - Date.now()).toBeGreaterThan(29 * 86_400_000);
      // the block lapses: it no longer blocks or lists
      await ctx.handle.db
        .updateTable("release_blocklist")
        .set({ expires_at: "2020-01-01T00:00:00.000Z" })
        .where("resource_ref", "=", ref)
        .execute();
      expect((await blockedReleaseTitles(ctx.handle.db, ref)).size).toBe(0);
      expect((await listBlocklist(ctx.handle.db, { resourceRef: ref })).total).toBe(0);
      // blocking again closes the lapsed row and starts a new always-block
      const again = await addBlocklistEntry(ctx.handle.db, { resourceRef: ref, releaseTitle: "Temp.Release" });
      expect(again.created).toBe(true);
      expect(again.id).not.toBe(first.id);
      expect((await listBlocklist(ctx.handle.db, { resourceRef: ref })).entries[0]!.expiresAt).toBeNull();
      await expect(
        addBlocklistEntry(ctx.handle.db, { resourceRef: `movie:${randomUUID()}`, releaseTitle: "X", expiresInDays: 0 })
      ).rejects.toThrow();
    });
  });
}
