import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ResourceGovernor } from "@mediarr/jobs";
import { parseUnraidVarIni, unraidPressureProbe } from "./services/unraidPressure.js";

let ctx: TestDbContext | undefined;
let dir: string | undefined;
afterEach(async () => {
  await ctx?.cleanup();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe("Unraid-aware scheduling", () => {
  it("reads parity check, rebuild and idle states from var.ini", () => {
    expect(parseUnraidVarIni('mdResyncPos="0"\nmdState="STARTED"')).toBeNull();
    expect(parseUnraidVarIni('mdResyncPos="12345"\nmdResyncAction="check P"')).toBe(
      "Unraid is running a parity check"
    );
    expect(parseUnraidVarIni('mdResyncPos="9"\nmdResyncAction="recon D5"')).toBe(
      "Unraid is rebuilding a disk"
    );
  });

  it("is off without a mount, and reports the mover from its pid file", async () => {
    expect(unraidPressureProbe({})).toBeNull();
    dir = mkdtempSync(path.join(tmpdir(), "mediarr-unraid-"));
    writeFileSync(path.join(dir, "var.ini"), 'mdResyncPos="0"\n');
    const pid = path.join(dir, "mover.pid");
    const probe = unraidPressureProbe({ stateDir: dir, moverPid: pid })!;
    expect(await probe()).toBeNull();
    writeFileSync(pid, "123");
    expect(await probe()).toBe("the Unraid mover is running");
  });

  it("defers non-urgent disk work but never imports while the host is busy", async () => {
    ctx = await createSqliteTestDb();
    const governor = new ResourceGovernor(ctx.handle.db);
    governor.setExternalPressure(async () => "Unraid is running a parity check");
    const job = (type: string, workload: string) =>
      ({ type, payload: "{}", workload, queued_at: new Date().toISOString() }) as never;
    const archival = await governor.admit(job("library.scan", "archival"));
    expect(archival.admit).toBe(false);
    expect(archival.reason).toMatch(/parity check; archival work waits/);
    expect((await governor.admit(job("library.import", "import"))).admit).toBe(true);
  });
});
