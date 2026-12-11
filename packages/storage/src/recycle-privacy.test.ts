import fsp from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { randomUUID, createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import { RecycleBin } from "./recycle.js";
import * as fsops from "./fsops.js";

let ctx: Awaited<ReturnType<typeof createSqliteTestDb>>, dir: string;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  dir = await fsp.mkdtemp(path.join(tmpdir(), "mediarr-recycle-private-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.cleanup();
  expect(path.basename(dir)).toMatch(/^mediarr-recycle-private-/);
  await fsp.rm(dir, { recursive: true, force: true });
});

it("seals explicit privacy scope in the durable intent and refuses a different retry scope", async () => {
  const source = path.join(dir, "own.bin");
  await fsp.writeFile(source, "own bytes");
  const snapshot = await fsops.sourceContentSnapshot(source),
    id = randomUUID();
  const bin = new RecycleBin(ctx.handle.db, path.join(dir, "recycle"));
  const cap = await mintTestCapability("FILESYSTEM_DESTRUCTIVE", "test.private-recycle");
  const review = {
    intentId: id,
    expectedSource: snapshot.identity,
    sha256: snapshot.sha256,
    privacyScope: "adult" as const,
  };
  await bin.recycleFile(cap, source, "integrity-orphan-remediation", review);
  const intent = await ctx.handle.db
    .selectFrom("recycle_intents")
    .select("expected")
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  expect(JSON.parse(intent.expected).privacyScope).toBe("adult");
  await expect(
    bin.recycleFile(cap, source, "integrity-orphan-remediation", {
      ...review,
      privacyScope: "public",
    })
  ).rejects.toThrow(/does not match/);
  expect((await bin.recoverIntent(id))?.id).toBe(id);
  expect(
    JSON.parse(
      (
        await ctx.handle.db
          .selectFrom("recycle_intents")
          .select("expected")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).expected
    ).privacyScope
  ).toBe("adult");
});

it("rechecks authorization before retiring a name in an interrupted linked restore", async () => {
  const id = randomUUID(),
    now = new Date().toISOString();
  const original = path.join(dir, "own.bin"),
    recycled = path.join(dir, "recycle", "2026-11-02", `${id}.bin`);
  await fsp.mkdir(path.dirname(recycled), { recursive: true });
  await fsp.writeFile(recycled, "own bytes");
  const snapshot = await fsops.sourceContentSnapshot(recycled);
  await fsp.link(recycled, original);
  await ctx.handle.db
    .insertInto("recycle_items")
    .values({
      id,
      original_path: original,
      recycle_path: recycled,
      size_bytes: 9,
      reason: "owned",
      deleted_at: now,
      retention_until: "2099-01-01T00:00:00Z",
      restored_at: null,
      purged_at: null,
    })
    .execute();
  await ctx.handle.db
    .insertInto("recycle_intents")
    .values({
      id,
      original_path: original,
      recycle_path: recycled,
      expected: JSON.stringify({
        source: snapshot.identity,
        privacyScope: "adult",
        restoreLinkCount: 1,
      }),
      sha256: createHash("sha256").update("own bytes").digest("hex"),
      reason: "owned",
      state: "restoring",
      created_at: now,
    })
    .execute();
  const retire = vi.spyOn(fsops, "retireLinkedSource");
  let checks = 0;
  const bin = new RecycleBin(ctx.handle.db, path.join(dir, "recycle"));
  await expect(
    bin.restore(
      id,
      await mintTestCapability("FILESYSTEM_DESTRUCTIVE", "test.restore"),
      async () => {
        if (++checks === 3) throw new Error("current private permission revoked");
      }
    )
  ).rejects.toThrow(/permission revoked/);
  expect(checks).toBe(3);
  expect(retire).not.toHaveBeenCalled();
  expect(await fsp.readFile(original, "utf8")).toBe("own bytes");
  expect(await fsp.readFile(recycled, "utf8")).toBe("own bytes");
});
