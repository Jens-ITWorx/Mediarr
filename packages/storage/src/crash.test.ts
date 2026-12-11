import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSqliteDb, migrateToLatest, type DbHandle } from "@mediarr/database";
import { ImportExecutor } from "./executor.js";
import { partialPathFor } from "./fsops.js";
import { testWriteAuthorizer } from "./testing.js";

/**
 * SIGKILL crash harness (M15, OPERATIONS_RESILIENCE §1): a REAL process is killed with no
 * chance to clean up while copying through the journal, then a fresh process resumes the same
 * plan. Expectations: the resumed execution reaches a verified terminal state, the source is
 * untouched, and the final target content matches the source byte-for-byte — "never assume a
 * thrown error means no mutation occurred", proven the hard way.
 */

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * Resume-time DB open with a bounded retry ONLY on the transient SQLITE_IOERR ("disk I/O error")
 * Windows raises when re-opening a WAL database whose -wal/-shm handles from the just-SIGKILL'd
 * child have not yet been reaped by the kernel — surfacing under the full parallel lane's disk
 * pressure (never standalone). This is a TEST-HARNESS artifact: in production a crash-recovery
 * open happens long after the crashed process is gone, not within milliseconds under 44x parallel
 * I/O, so product createSqliteDb stays deliberately fail-fast (a real disk fault must surface).
 * The retry is bounded and error-specific — it cannot mask a persistent fault.
 */
async function openSqliteResilient(dbPath: string): Promise<DbHandle> {
  const MAX_ATTEMPTS = 8;
  for (let attempt = 1; ; attempt++) {
    try {
      return createSqliteDb(dbPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const transient = /disk i\/o error|SQLITE_IOERR|database is locked|SQLITE_BUSY/i.test(msg);
      if (!transient || attempt >= MAX_ATTEMPTS) throw err;
      // observable evidence when the race actually fires (so the retry is never a silent mask)
      process.stderr.write(
        `[crash-test] transient WAL re-open IOERR, retry ${attempt}/${MAX_ATTEMPTS}: ${msg}\n`
      );
      await sleep(attempt * 25); // brief backoff while the kernel reaps the killed child's handles
    }
  }
}

let tmp: string;
let dbPath: string;
let sourcePath: string;
let targetPath: string;
let sourceSha: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-crash-"));
  dbPath = path.join(tmp, "journal.db");
  sourcePath = path.join(tmp, "downloads", "Big.Movie.2020.1080p.mkv");
  targetPath = path.join(tmp, "library", "Big Movie (2020)", "Big Movie (2020).mkv");

  // ~200MB of pseudo-random data — wide enough kill window on any disk
  const chunk = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < chunk.length; i += 4) chunk.writeUInt32LE((i * 2654435761) >>> 0, i);
  const parts: Buffer[] = [];
  for (let i = 0; i < 200; i++) parts.push(chunk);
  const data = Buffer.concat(parts);
  mkdirSync(path.dirname(sourcePath), { recursive: true });
  writeFileSync(sourcePath, data);
  sourceSha = createHash("sha256").update(data).digest("hex");

  const handle = createSqliteDb(dbPath);
  await migrateToLatest(handle.db);
  await handle.destroy();
}, 120_000);

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function fileSha(p: string): string {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

describe("SIGKILL mid-copy", () => {
  it("a resumed executor completes the plan with verified content and an intact source", async () => {
    const planIdOut = path.join(tmp, "planid.txt");
    // spawn node+tsx directly (no shell wrapper — SIGKILL must hit the actual worker process)
    const tsxCandidates = [
      path.join(here, "../../../apps/server/node_modules/tsx/dist/loader.mjs"),
      path.join(here, "../../../node_modules/tsx/dist/loader.mjs"),
    ];
    const tsxLoader = tsxCandidates.find((p) => existsSync(p));
    if (!tsxLoader) throw new Error("tsx loader not found for crash child");
    // The CLI spawns another Node process: killing that wrapper leaves the copier alive.
    const pidOut = path.join(tmp, "worker-pid.txt");
    const child = spawn(
      process.execPath,
      [
        "--import",
        pathToFileURL(tsxLoader).href,
        path.join(here, "crash-child.mts"),
        dbPath,
        sourcePath,
        targetPath,
        planIdOut,
        pidOut,
      ],
      { cwd: path.join(here, ".."), stdio: ["ignore", "ignore", "pipe"] }
    );
    let childStderr = "";
    child.stderr!.on("data", (c: Buffer) => (childStderr += c.toString()));
    const exited = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", () => resolve());
    });

    // kill the instant the partial target appears — the copy is in flight RIGHT NOW
    const partial = partialPathFor(targetPath);
    const deadline = Date.now() + 60_000;
    let sawPartial = false;
    while (Date.now() < deadline) {
      if (existsSync(partial)) {
        sawPartial = true;
        break;
      }
      if (child.exitCode !== null) break; // finished before we could kill: still assert below
      await sleep(5);
    }
    child.kill("SIGKILL");
    await exited;

    expect(Number(readFileSync(pidOut, "utf8")), "SIGKILL must target the executor itself").toBe(
      child.pid
    );
    if (process.platform !== "win32") expect(child.signalCode).toBe("SIGKILL");

    if (!existsSync(planIdOut))
      throw new Error(`child failed before writing plan id: ${childStderr.slice(0, 1500)}`);
    const planId = readFileSync(planIdOut, "utf8").trim();

    // the kill must have landed mid-execution for the test to mean anything
    expect(sawPartial).toBe(true);
    expect(existsSync(targetPath)).toBe(false); // never placed by the killed process

    // fresh process resumes the SAME plan through the journal (resilient open: the killed child's
    // WAL/shm handles may be mid-reclamation on Windows — see openSqliteResilient)
    const handle: DbHandle = await openSqliteResilient(dbPath);
    const executor = new ImportExecutor(handle.db, { authorizeWrite: testWriteAuthorizer() });
    // V3-H11 crash-recovery contract: usually the SIGKILL lands mid-COPY (the reservation set is already
    // complete, so this single resume completes). But if it rarely lands mid-RESERVATION, the first
    // resume CLEARS the incomplete set and fails closed with RESERVATION_SET_INCOMPLETE, and the NEXT
    // execute rebuilds — exactly how the production retry loop drives it. Drive to the terminal outcome
    // the same way, tolerating ONLY that one documented transient reason (any other failure still fails).
    let report = await executor.execute(planId);
    for (
      let attempt = 0;
      attempt < 3 && report.status === "failed" && report.reason === "RESERVATION_SET_INCOMPLETE";
      attempt++
    ) {
      report = await executor.execute(planId);
    }
    expect(
      report.status,
      `resume outcome: ${report.status} (${report.reason ?? "no reason"})`
    ).toBe("completed");

    expect(fileSha(targetPath)).toBe(sourceSha); // verified, byte-identical
    expect(fileSha(sourcePath)).toBe(sourceSha); // source untouched (preserveSource)
    expect(existsSync(partial)).toBe(false); // no litter left behind

    // resuming an already-completed plan is a no-op, not a re-copy
    const again = await executor.execute(planId);
    expect(again.status).toBe("completed");
    await handle.destroy();
  }, 180_000);
});
