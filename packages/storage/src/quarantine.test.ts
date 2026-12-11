import { existsSync, mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { Quarantine } from "./quarantine.js";
import { scanPayload } from "./payload-guard.js";
import { testDestructiveAuthorizer } from "./testing.js";

/**
 * Quarantine (§29): unsafe output is contained, with provenance, and containment itself is a guarded
 * filesystem mutation — under Safe Mode / Observe it degrades to a plan, never a silent move.
 */

let ctx: TestDbContext;
let tmp: string;
const downloads = () => path.join(tmp, "downloads");
const quarantineDir = () => path.join(tmp, "quarantine");

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-quar-"));
  mkdirSync(downloads(), { recursive: true });
  mkdirSync(quarantineDir(), { recursive: true });
});
afterEach(async () => {
  await ctx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const PE = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const MKV = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

function write(name: string, bytes: Buffer): string {
  const p = path.join(downloads(), name);
  writeFileSync(p, bytes);
  return p;
}

const q = () => new Quarantine(ctx.handle.db, quarantineDir());

describe("quarantine contains unsafe payloads with provenance", () => {
  it("moves the payload into the quarantine root and records why", async () => {
    const bad = write("bonus.exe", PE);
    const scan = await scanPayload([bad]);
    expect(scan.failClosed).toBe(true);

    const cap = await testDestructiveAuthorizer()();
    const records = await q().quarantine(cap!, scan.denied, {
      grabId: "grab-1",
      reason: "denied-payload",
    });

    expect(records).toHaveLength(1);
    const record = records[0]!;
    // contained: the new location is inside the quarantine root and nowhere else
    expect(record.quarantinePath.startsWith(quarantineDir())).toBe(true);
    expect(existsSync(record.quarantinePath)).toBe(true);
    // the original is gone from the completed area, so no retry can import around the decision
    expect(existsSync(bad)).toBe(false);
    // provenance: where it came from, what it was, and why
    expect(record.originalPath).toBe(bad);
    expect(record.classification).toBe("DENIED");
    expect(record.deviceId).toBeTruthy();
    expect(record.inode).toBeTruthy();
    expect(JSON.parse(record.evidence).reason).toMatch(/executable/i);
  });

  it("persists quarantined items for review and records an operator decision", async () => {
    const cap = await testDestructiveAuthorizer()();
    const scan = await scanPayload([write("x.exe", PE)]);
    const [record] = await q().quarantine(cap!, scan.denied, {
      grabId: null,
      reason: "denied-payload",
    });

    const open = await q().list();
    expect(open.map((r) => r.id)).toContain(record!.id);

    await q().resolve(record!.id, "discarded", "operator confirmed it is junk");
    expect((await q().list()).map((r) => r.id)).not.toContain(record!.id);
    // resolving does NOT destroy the evidence — the file is still there for forensics
    expect(existsSync(record!.quarantinePath)).toBe(true);
  });

  it("does not disturb legitimate media sitting next to a denied file", async () => {
    const good = write("Movie.mkv", MKV);
    const bad = write("setup.exe", PE);
    const scan = await scanPayload([good, bad]);

    const cap = await testDestructiveAuthorizer()();
    await q().quarantine(cap!, scan.denied, { grabId: null, reason: "denied-payload" });

    expect(existsSync(bad)).toBe(false);
    expect(existsSync(good)).toBe(true);
    expect(statSync(good).size).toBe(MKV.length);
  });

  it("survives a name collision inside one quarantine batch", async () => {
    const cap = await testDestructiveAuthorizer()();
    const a = write("dup.exe", PE);
    const scanA = await scanPayload([a]);
    const [first] = await q().quarantine(cap!, scanA.denied, { grabId: null, reason: "denied-payload" });
    const b = write("dup.exe", PE);
    const scanB = await scanPayload([b]);
    const [second] = await q().quarantine(cap!, scanB.denied, { grabId: null, reason: "denied-payload" });
    expect(first!.quarantinePath).not.toBe(second!.quarantinePath);
    expect(existsSync(first!.quarantinePath)).toBe(true);
    expect(existsSync(second!.quarantinePath)).toBe(true);
  });
});

describe("quarantine is a guarded mutation", () => {
  it("refuses to move anything without a destructive capability", async () => {
    const bad = write("bad.exe", PE);
    const scan = await scanPayload([bad]);
    await expect(
      // a plain object is not a broker-minted capability
      q().quarantine({ effectClass: "FILESYSTEM_WRITE" } as never, scan.denied, {
        grabId: null,
        reason: "denied-payload",
      })
    ).rejects.toThrow();
    // the file is untouched — a denied effect is not a partial effect
    expect(existsSync(bad)).toBe(true);
  });

  it("plans without touching the filesystem (Safe Mode / Observe path)", async () => {
    const bad = write("planned.exe", PE);
    const scan = await scanPayload([bad]);
    const plan = q().plan(scan.denied, "denied-payload");

    expect(plan.planOnly).toBe(true);
    expect(plan.items).toHaveLength(1);
    expect(plan.items[0]!.sourcePath).toBe(bad);
    expect(plan.explanation).toBeTruthy();
    // diagnosis happened, nothing moved
    expect(existsSync(bad)).toBe(true);
    expect(await q().list()).toEqual([]);
  });
});
