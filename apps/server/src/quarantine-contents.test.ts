import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { QuarantineItemsTable } from "@mediarr/database";
import { lstatSourceIdentity } from "@mediarr/storage";
import { quarantineContents } from "./services/quarantineContents.js";

describe("quarantine contents (OP083)", () => {
  let ctx: TestDbContext;
  let root: string;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    root = mkdtempSync(path.join(tmpdir(), "mediarr-quarantine-contents-"));
  });
  afterEach(async () => {
    await ctx.cleanup();
    rmSync(root, { recursive: true, force: true });
  });

  const contain = async (id: string, name: string, bytes: Buffer, grabId = "grab-1"): Promise<QuarantineItemsTable> => {
    mkdirSync(path.join(root, "batch"), { recursive: true });
    const file = path.join(root, "batch", name);
    writeFileSync(file, bytes);
    const identity = await lstatSourceIdentity(file);
    const row: QuarantineItemsTable = {
      id, grab_id: grabId, original_path: `/downloads/${name}`, quarantine_path: file, size_bytes: identity.sizeBytes,
      device_id: identity.deviceId, inode: identity.inode, reason: "denied-payload", classification: "DENIED",
      evidence: "{}", quarantined_at: new Date().toISOString(), released_at: null, released_reason: null,
    };
    await ctx.handle.db.insertInto("quarantine_items").values(row).execute();
    return row;
  };
  const all = async (rows: QuarantineItemsTable[]) => rows;

  it("reports an unchanged file, what its bytes are and the rest of the payload", async () => {
    const exe = await contain("q1", "Movie.mkv", Buffer.from("MZ\x90\x00 fake executable"));
    await contain("q2", "Codec.exe", Buffer.from("MZ"));
    const result = await quarantineContents(ctx.handle.db, root, exe, all);
    expect(result.state).toBe("unchanged");
    expect(result.declaredKind).toBe("media");
    expect(result.detectedType).toBe("pe-executable");
    expect(result.payload.map((file) => file.name)).toEqual(["Codec.exe", "Movie.mkv"]);
  });

  it("says when the file changed, vanished or lies outside the quarantine root", async () => {
    const item = await contain("q3", "A.mkv", Buffer.from("\x1aE\xdf\xa3 matroska"));
    writeFileSync(item.quarantine_path, Buffer.from("\x1aE\xdf\xa3 matroska and more bytes"));
    expect((await quarantineContents(ctx.handle.db, root, item, all)).state).toBe("changed");
    rmSync(item.quarantine_path);
    expect((await quarantineContents(ctx.handle.db, root, item, all)).state).toBe("missing");
    const outside = { ...item, quarantine_path: path.join(tmpdir(), "elsewhere.mkv") };
    expect((await quarantineContents(ctx.handle.db, root, outside, all)).state).toBe("outside_root");
  });
});
