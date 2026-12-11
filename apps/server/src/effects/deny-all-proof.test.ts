import { mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RuntimeMode } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { RecycleBin, ImportExecutor, planImport, sourceContentSnapshot } from "@mediarr/storage";
import { BlackholeAdapter, TransmissionAdapter, DelugeAdapter, type ClientConfig } from "@mediarr/download-clients";
import { SafeHttpClient } from "@mediarr/networking";
import { RuntimeModeService, MutationGuard } from "../services/operations.js";
import { EffectBroker } from "./broker.js";
import { GuardedRecycleBin } from "./guardedRecycle.js";
import { GuardedDownloadClient } from "./guarded.js";
import { effectForJob, isEffectfulJob } from "./jobEffects.js";
import { DENY_ALL_MAINTENANCE_INVENTORY } from "./maintenance.js";
import type { EffectClass, EffectCapability } from "@mediarr/effects";

/**
 * V3-C1 (Section 4) — the EXHAUSTIVE deny-all proof. Across all six operational profiles
 * (Normal / Safe / Paused / Maintenance / Drain / DENY_ALL) it proves three things:
 *
 *  Part A — a low-level mutator cannot be driven at all without a genuine broker-issued capability
 *           (null / forged / wrong-class all fail closed; zero mutation), independent of mode.
 *  Part B — the broker's per-mode authorization exactly matches the intended truth table for every
 *           effect class (the central gate denies the right effects in the right modes).
 *  Part C — driving the REAL low-level infra (recycle bin, download client, journal executor) through
 *           the proper guarded path produces the mutation IFF the class is allowed in that mode, and
 *           ZERO filesystem / download-client / DB mutation whenever it is denied.
 *
 * Together: a business side effect against low-level infra is impossible under a denying profile
 * without intentionally defeating the type/package/architecture boundary (Part A), and the profiles
 * deny exactly what they should (Parts B/C).
 */

const ALL_CLASSES: EffectClass[] = ["READ", "EXTERNAL_READ", "DB_MUTATE", "ACQUISITION", "FILESYSTEM_WRITE", "FILESYSTEM_DESTRUCTIVE", "EXTERNAL_MUTATION", "CONFIG_MUTATION", "SCHEDULE", "MAINTENANCE"];

interface Profile {
  label: string;
  mode: RuntimeMode;
  denyAll: boolean;
  allowed: Record<EffectClass, boolean>;
}

// The intended truth table, written OUT LONGHAND as an independent second source of truth (so drift in
// MODE_SEMANTICS or EFFECT_RISK is caught here, not silently mirrored).
const PROFILES: Profile[] = [
  { label: "Normal", mode: "normal", denyAll: false, allowed: { READ: true, EXTERNAL_READ: true, DB_MUTATE: true, ACQUISITION: true, FILESYSTEM_WRITE: true, FILESYSTEM_DESTRUCTIVE: true, EXTERNAL_MUTATION: true, CONFIG_MUTATION: true, SCHEDULE: true, MAINTENANCE: true } },
  { label: "Safe", mode: "safe", denyAll: false, allowed: { READ: true, EXTERNAL_READ: true, DB_MUTATE: true, ACQUISITION: true, FILESYSTEM_WRITE: true, FILESYSTEM_DESTRUCTIVE: false, EXTERNAL_MUTATION: true, CONFIG_MUTATION: true, SCHEDULE: true, MAINTENANCE: true } },
  { label: "Paused", mode: "paused", denyAll: false, allowed: { READ: true, EXTERNAL_READ: true, DB_MUTATE: true, ACQUISITION: false, FILESYSTEM_WRITE: true, FILESYSTEM_DESTRUCTIVE: true, EXTERNAL_MUTATION: true, CONFIG_MUTATION: true, SCHEDULE: true, MAINTENANCE: true } },
  { label: "Maintenance", mode: "maintenance", denyAll: false, allowed: { READ: true, EXTERNAL_READ: true, DB_MUTATE: true, ACQUISITION: false, FILESYSTEM_WRITE: true, FILESYSTEM_DESTRUCTIVE: true, EXTERNAL_MUTATION: true, CONFIG_MUTATION: true, SCHEDULE: true, MAINTENANCE: true } },
  { label: "Drain", mode: "drain", denyAll: false, allowed: { READ: true, EXTERNAL_READ: true, DB_MUTATE: true, ACQUISITION: false, FILESYSTEM_WRITE: true, FILESYSTEM_DESTRUCTIVE: true, EXTERNAL_MUTATION: true, CONFIG_MUTATION: true, SCHEDULE: false, MAINTENANCE: true } },
  // DENY_ALL (Observe/Shadow): the mode value is irrelevant — the deny-all flag denies every non-read effect.
  { label: "DENY_ALL", mode: "normal", denyAll: true, allowed: { READ: true, EXTERNAL_READ: true, DB_MUTATE: false, ACQUISITION: false, FILESYSTEM_WRITE: false, FILESYSTEM_DESTRUCTIVE: false, EXTERNAL_MUTATION: false, CONFIG_MUTATION: false, SCHEDULE: false, MAINTENANCE: false } },
];

let ctx: TestDbContext;
let tmp: string;

async function setProfile(p: Profile): Promise<void> {
  const set = async (key: string, value: string) => {
    const existing = await ctx.handle.db.selectFrom("app_settings").select("key").where("key", "=", key).executeTakeFirst();
    if (existing) await ctx.handle.db.updateTable("app_settings").set({ value, updated_at: nowIso() }).where("key", "=", key).execute();
    else await ctx.handle.db.insertInto("app_settings").values({ key, value, updated_at: nowIso() }).execute();
  };
  await set("runtime.mode", p.mode);
  await set("runtime.denyAllSideEffects", p.denyAll ? "1" : "0");
}

function makeBroker(): EffectBroker {
  const modes = new RuntimeModeService(ctx.handle.db);
  const guard = new MutationGuard(modes, async () => (await ctx.handle.db.selectFrom("app_settings").select("value").where("key", "=", "runtime.denyAllSideEffects").executeTakeFirst())?.value === "1");
  return new EffectBroker(guard);
}

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-denyproof-"));
});
afterEach(async () => {
  await ctx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

// ---- Part A — a raw mutator does NOTHING without a genuine capability (mode-independent) ----------
describe("Part A: low-level mutators fail closed without a genuine broker capability", () => {
  const forged = { effectClass: "FILESYSTEM_DESTRUCTIVE", op: "x", mode: "normal", actor: null, correlationId: null, issuedAt: 0 } as unknown as EffectCapability;

  it("RecycleBin.recycleFile refuses null / forged / wrong-class capability — file stays on disk", async () => {
    const bin = new RecycleBin(ctx.handle.db, path.join(tmp, "recycle"));
    const victim = path.join(tmp, "keep.mkv");
    writeFileSync(victim, "precious bytes");
    // null
    await expect(bin.recycleFile(null as unknown as EffectCapability, victim, "r")).rejects.toThrow(/capability/i);
    // forged (carries the shape but is not in the ISSUED registry)
    await expect(bin.recycleFile(forged, victim, "r")).rejects.toThrow(/forged|capability/i);
    // wrong class: a genuine FILESYSTEM_WRITE cap does not satisfy a destructive op
    const writeGrant = await makeBroker().authorize("FILESYSTEM_WRITE", "x"); // normal mode by default → granted
    expect(writeGrant.granted).toBe(true);
    if (writeGrant.granted) await expect(bin.recycleFile(writeGrant.capability, victim, "r")).rejects.toThrow(/FILESYSTEM_DESTRUCTIVE/);
    expect(existsSync(victim)).toBe(true); // never deleted
    const rows = await ctx.handle.db.selectFrom("recycle_items").selectAll().execute();
    expect(rows.length).toBe(0);
  });

  it("BlackholeAdapter.add refuses a non-ACQUISITION / forged capability — no file dispatched", async () => {
    const adapter = new BlackholeAdapter();
    const watchDir = path.join(tmp, "watch");
    await fsp.mkdir(watchDir, { recursive: true });
    const config: ClientConfig = { id: "c1", name: "bh", kind: "blackhole", host: null, port: null, useSsl: false, urlBase: null, username: null, password: null, apiKey: null, category: null, settings: { watchDir, outputDir: path.join(tmp, "out") } };
    const input = { fileName: "r.torrent", fileContent: new Uint8Array([1, 2, 3]) };
    await expect(adapter.add(forged, config, input)).rejects.toThrow(/ACQUISITION|capability/i);
    const writeGrant = await makeBroker().authorize("FILESYSTEM_WRITE", "x");
    if (writeGrant.granted) await expect(adapter.add(writeGrant.capability, config, input)).rejects.toThrow(/ACQUISITION/);
    expect(readdirSync(watchDir).length).toBe(0); // nothing dispatched
  });

  it("download-client remove refuses null / forged capability — the assertion fires before any client call", async () => {
    const adapter = new TransmissionAdapter(new SafeHttpClient({ allowPrivateHosts: [], retries: 0 }));
    const config: ClientConfig = { id: "t", name: "t", kind: "transmission", host: "127.0.0.1", port: 9091, useSsl: false, urlBase: null, username: null, password: null, apiKey: null, category: null, settings: {} };
    // null and forged both throw at assertCapability — no RPC to the (nonexistent) client is attempted
    await expect(adapter.remove(null as unknown as EffectCapability, config, "abc", { deleteData: true })).rejects.toThrow(/EXTERNAL_MUTATION|capability/i);
    await expect(adapter.remove(forged, config, "abc", { deleteData: true })).rejects.toThrow(/EXTERNAL_MUTATION|forged|capability/i);
    // a genuine ACQUISITION cap does not satisfy the EXTERNAL_MUTATION remove op
    const acq = await makeBroker().authorize("ACQUISITION", "x");
    if (acq.granted) await expect(adapter.remove(acq.capability, config, "abc", { deleteData: true })).rejects.toThrow(/EXTERNAL_MUTATION/);
  });

  it("V5-F5: Deluge (owner's primary client) pause/resume/setPriority fail closed without a capability", async () => {
    const deluge = new DelugeAdapter(new SafeHttpClient({ allowPrivateHosts: [], retries: 0 }));
    const config: ClientConfig = { id: "d", name: "d", kind: "deluge", host: "127.0.0.1", port: 8112, useSsl: false, urlBase: null, username: null, password: null, apiKey: "x", category: null, settings: {} };
    // every mutating adapter method asserts EXTERNAL_MUTATION BEFORE any RPC to the (nonexistent) client
    await expect(deluge.pause!(null as unknown as EffectCapability, config, "abc")).rejects.toThrow(/EXTERNAL_MUTATION|capability/i);
    await expect(deluge.resume!(forged, config, "abc")).rejects.toThrow(/EXTERNAL_MUTATION|forged|capability/i);
    // a genuine FILESYSTEM_WRITE cap does NOT satisfy the EXTERNAL_MUTATION op
    const wr = await makeBroker().authorize("FILESYSTEM_WRITE", "x");
    if (wr.granted) await expect(deluge.pause!(wr.capability, config, "abc")).rejects.toThrow(/EXTERNAL_MUTATION/);
    // add + remove too (add asserts ACQUISITION, remove EXTERNAL_MUTATION) — nothing dispatched
    await expect(deluge.add(null as unknown as EffectCapability, config, { url: "magnet:?x" })).rejects.toThrow(/ACQUISITION|capability/i);
    await expect(deluge.remove!(null as unknown as EffectCapability, config, "abc", { deleteData: true })).rejects.toThrow(/EXTERNAL_MUTATION|capability/i);
  });

  it("ImportExecutor.execute fails closed when the authorizer yields null — no placement, source intact", async () => {
    const source = path.join(tmp, "src.mkv");
    writeFileSync(source, "movie");
    const target = path.join(tmp, "lib", "src.mkv");
    const plan = await planImport({ files: [{ sourcePath: source, targetPath: target, role: "media" }], policy: { preferHardlink: false, allowReflink: false, allowMove: true }, preserveSource: true });
    const executor = new ImportExecutor(ctx.handle.db, { authorizeWrite: async () => null });
    await executor.createPlan(plan);
    const report = await executor.execute(plan.id);
    expect(report.status).toBe("failed");
    expect(report.reason).toBe("filesystem_write_denied");
    expect(existsSync(target)).toBe(false);
    expect(existsSync(source)).toBe(true);
  });
});

// ---- Part B — the broker's per-mode authorization matches the truth table exactly ---------------
describe("Part B: the broker authorizes exactly the truth table for every profile × effect class", () => {
  for (const p of PROFILES) {
    it(`${p.label}: authorize() grants exactly the allowed classes`, async () => {
      await setProfile(p);
      const broker = makeBroker();
      for (const cls of ALL_CLASSES) {
        const grant = await broker.authorize(cls, `probe:${cls}`);
        expect(grant.granted, `${p.label} / ${cls} expected granted=${p.allowed[cls]}`).toBe(p.allowed[cls]);
      }
    });
  }
});

// ---- Part C — real infra: mutation happens IFF allowed; zero mutation when denied ---------------
describe("fenced recycling retains the central destructive-effect gate", () => {
  it.each(["distinct bytes", "same bytes"])(
    "does not consume a %s replacement introduced in the last execution callback",
    async (variant) => {
      await setProfile(PROFILES[0]!);
      const victim = path.join(tmp, "reviewed-callback-victim.mp3");
      const retained = path.join(tmp, "retained-callback-original.mp3");
      const original = Buffer.from("reviewed callback original");
      const replacement =
        variant === "same bytes" ? original : Buffer.from("unreviewed callback replacement");
      await fsp.writeFile(victim, original);
      const snapshot = await sourceContentSnapshot(victim);
      const guarded = new GuardedRecycleBin(
        makeBroker(),
        new RecycleBin(ctx.handle.db, path.join(tmp, "recycle"))
      );
      let checks = 0;
      await expect(
        guarded.recycleFileReviewedFenced(
          victim,
          "reviewed callback proof",
          {
            intentId: "reviewed_callback_fixture",
            expectedSource: snapshot.identity,
            sha256: snapshot.sha256,
          },
          async () => {
            if (++checks === 3) {
              await fsp.rename(victim, retained);
              await fsp.writeFile(victim, replacement);
            }
          }
        )
      ).rejects.toThrow();
      expect(checks).toBe(3);
      expect(await fsp.readFile(victim)).toEqual(replacement);
      expect(await fsp.readFile(retained)).toEqual(original);
      expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
    }
  );

  for (const p of PROFILES) {
    it(`${p.label}: reviewed fenced recycling obeys the same destructive-effect gate`, async () => {
      await setProfile(p);
      const victim = path.join(tmp, "reviewed-fenced-victim.mp3");
      writeFileSync(victim, "reviewed original audiobook");
      const snapshot = await sourceContentSnapshot(victim);
      const guarded = new GuardedRecycleBin(
        makeBroker(),
        new RecycleBin(ctx.handle.db, path.join(tmp, "recycle"))
      );
      expect(typeof guarded.recycleFileReviewedFenced).toBe("function");
      let checks = 0;
      let recycled = false;
      try {
        await guarded.recycleFileReviewedFenced(
          victim,
          "reviewed fenced proof",
          {
            intentId: `reviewed_${p.label}`,
            expectedSource: snapshot.identity,
            sha256: snapshot.sha256,
          },
          async () => {
            checks++;
          }
        );
        recycled = true;
      } catch {
        /* denied profiles retain the reviewed original */
      }
      expect(recycled).toBe(p.allowed.FILESYSTEM_DESTRUCTIVE);
      expect(existsSync(victim)).toBe(!p.allowed.FILESYSTEM_DESTRUCTIVE);
      expect(checks).toBe(p.allowed.FILESYSTEM_DESTRUCTIVE ? 3 : 1);
      expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toHaveLength(
        p.allowed.FILESYSTEM_DESTRUCTIVE ? 1 : 0
      );
    });
  }

  it.each(["distinct bytes", "same bytes"])(
    "preserves a %s replacement introduced by the actual destructive grant",
    async (variant) => {
      await setProfile(PROFILES[0]!);
      const victim = path.join(tmp, "reviewed-grant-victim.mp3");
      const retained = path.join(tmp, "retained-original.mp3");
      const original = Buffer.from("reviewed original audiobook");
      const replacement =
        variant === "same bytes" ? original : Buffer.from("unreviewed replacement audiobook");
      await fsp.writeFile(victim, original);
      const snapshot = await sourceContentSnapshot(victim);
      const broker = makeBroker();
      const require = broker.require.bind(broker);
      broker.require = async (...args) => {
        const cap = await require(...args);
        await fsp.rename(victim, retained);
        await fsp.writeFile(victim, replacement);
        return cap;
      };
      const guarded = new GuardedRecycleBin(
        broker,
        new RecycleBin(ctx.handle.db, path.join(tmp, "recycle"))
      );
      await expect(
        guarded.recycleFileReviewedFenced(
          victim,
          "reviewed grant proof",
          {
            intentId: "reviewed_grant_fixture",
            expectedSource: snapshot.identity,
            sha256: snapshot.sha256,
          },
          async () => {}
        )
      ).rejects.toThrow();
      expect(await fsp.readFile(victim)).toEqual(replacement);
      expect(await fsp.readFile(retained)).toEqual(original);
      expect(await ctx.handle.db.selectFrom("recycle_intents").selectAll().execute()).toEqual([]);
      expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
    }
  );

  for (const p of PROFILES) {
    it(`${p.label}: actual fenced recycling obeys the effect profile`, async () => {
      await setProfile(p);
      const victim = path.join(tmp, "fenced-victim.mp3");
      writeFileSync(victim, "original audiobook");
      const bin = new RecycleBin(ctx.handle.db, path.join(tmp, "recycle"));
      const guarded = new GuardedRecycleBin(makeBroker(), bin);
      let checks = 0;
      let recycled = false;
      try {
        await guarded.recycleFileFenced(victim, "fenced proof", async () => { checks++; });
        recycled = true;
      } catch { /* denied profiles retain the original */ }
      expect(recycled).toBe(p.allowed.FILESYSTEM_DESTRUCTIVE);
      expect(existsSync(victim)).toBe(!p.allowed.FILESYSTEM_DESTRUCTIVE);
      expect(checks).toBe(p.allowed.FILESYSTEM_DESTRUCTIVE ? 3 : 1);
      expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute())
        .toHaveLength(p.allowed.FILESYSTEM_DESTRUCTIVE ? 1 : 0);
    });
  }

  it("retains the original when execution is lost during actual broker authorization", async () => {
    await setProfile(PROFILES[0]!);
    const victim = path.join(tmp, "revoked-victim.mp3");
    writeFileSync(victim, "original audiobook");
    const broker = makeBroker();
    const require = broker.require.bind(broker);
    let active = true;
    broker.require = async (...args) => {
      const cap = await require(...args);
      active = false;
      return cap;
    };
    const bin = new RecycleBin(ctx.handle.db, path.join(tmp, "recycle"));
    await expect(new GuardedRecycleBin(broker, bin).recycleFileFenced(
      victim, "fenced proof", async () => { if (!active) throw new Error("execution revoked"); }
    )).rejects.toThrow("execution revoked");
    expect(await fsp.readFile(victim, "utf8")).toBe("original audiobook");
    expect(await ctx.handle.db.selectFrom("recycle_intents").selectAll().execute()).toEqual([]);
  });
});

describe("Part C: real low-level infra mutates IFF the effect is allowed in the profile", () => {
  for (const p of PROFILES) {
    it(`${p.label}: recycle / download-dispatch / journaled-write obey the profile (0 mutation when denied)`, async () => {
      await setProfile(p);
      const broker = makeBroker();

      // (1) FILESYSTEM_DESTRUCTIVE — recycle a real file through the guarded bin
      const bin = new RecycleBin(ctx.handle.db, path.join(tmp, p.label, "recycle"));
      const guardedRecycle = new GuardedRecycleBin(broker, bin);
      const victim = path.join(tmp, p.label, "victim.mkv");
      await fsp.mkdir(path.dirname(victim), { recursive: true });
      writeFileSync(victim, "bytes");
      let recycled = false;
      try {
        await guardedRecycle.recycleFile(victim, "proof");
        recycled = true;
      } catch { /* denied → fail closed */ }
      expect(recycled, `${p.label}: recycle allowed`).toBe(p.allowed.FILESYSTEM_DESTRUCTIVE);
      // fail-closed invariant: when denied, the file is STILL ON DISK and no recycle row exists
      expect(existsSync(victim)).toBe(!p.allowed.FILESYSTEM_DESTRUCTIVE);
      const recycleRows = await ctx.handle.db.selectFrom("recycle_items").selectAll().execute();
      expect(recycleRows.length).toBe(p.allowed.FILESYSTEM_DESTRUCTIVE ? 1 : 0);

      // (2) ACQUISITION — dispatch to a real blackhole download client through the guarded wrapper
      const adapter = new BlackholeAdapter();
      const guardedClient = new GuardedDownloadClient(adapter);
      const watchDir = path.join(tmp, p.label, "watch");
      await fsp.mkdir(watchDir, { recursive: true });
      const config: ClientConfig = { id: "c", name: "bh", kind: "blackhole", host: null, port: null, useSsl: false, urlBase: null, username: null, password: null, apiKey: null, category: null, settings: { watchDir, outputDir: path.join(tmp, p.label, "out") } };
      const acqGrant = await broker.authorize("ACQUISITION", "download.add");
      if (acqGrant.granted) await guardedClient.add(acqGrant.capability, config, { fileName: "r.torrent", fileContent: new Uint8Array([1, 2, 3]) });
      expect(acqGrant.granted, `${p.label}: acquire allowed`).toBe(p.allowed.ACQUISITION);
      expect(readdirSync(watchDir).length).toBe(p.allowed.ACQUISITION ? 1 : 0); // dispatched IFF allowed

      // (3) FILESYSTEM_WRITE — a journaled import through the broker-bound authorizer
      const source = path.join(tmp, p.label, "src.mkv");
      writeFileSync(source, "movie");
      const target = path.join(tmp, p.label, "lib", "src.mkv");
      const plan = await planImport({ files: [{ sourcePath: source, targetPath: target, role: "media" }], policy: { preferHardlink: false, allowReflink: false, allowMove: false }, preserveSource: true });
      const executor = new ImportExecutor(ctx.handle.db, { authorizeWrite: async () => { const g = await broker.authorize("FILESYSTEM_WRITE", "import.execute"); return g.granted ? g.capability : null; } });
      await executor.createPlan(plan);
      const report = await executor.execute(plan.id);
      expect(report.status === "completed", `${p.label}: fs-write allowed`).toBe(p.allowed.FILESYSTEM_WRITE);
      expect(existsSync(target)).toBe(p.allowed.FILESYSTEM_WRITE); // placed IFF allowed
    });
  }
});

// ---- Part D — admission decision for representative jobs matches the matrix (0 admitted when denied) --
describe("Part D: the admission decision for real job types tracks the profile matrix", () => {
  // one representative registered job per effect class the admission wrap authorizes against
  const REPRESENTATIVE: { type: string; cls: EffectClass }[] = [
    { type: "acquire.search", cls: "ACQUISITION" },
    { type: "import.grab", cls: "FILESYSTEM_WRITE" },
    { type: "representation.retention.prune", cls: "FILESYSTEM_DESTRUCTIVE" },
    { type: "operations.sweep", cls: "DB_MUTATE" },
  ];

  for (const p of PROFILES) {
    it(`${p.label}: each effectful job is admitted IFF its effect class is allowed`, async () => {
      await setProfile(p);
      const broker = makeBroker();
      for (const r of REPRESENTATIVE) {
        // the admission wrap resolves the job's class exactly this way, then throws if not granted
        expect(effectForJob(r.type)).toBe(r.cls);
        const grant = await broker.authorize(r.cls, `enqueue:${r.type}`);
        const wouldAdmit = grant.granted;
        expect(wouldAdmit, `${p.label}: admit ${r.type} (${r.cls})`).toBe(p.allowed[r.cls]);
        // every representative except the DB maintenance one is an "effectful" job by tier
        if (r.type !== "operations.sweep") expect(isEffectfulJob(r.type)).toBe(true);
      }
      // the deny-all invariant, stated directly: under DENY_ALL not one effectful class is admitted
      if (p.label === "DENY_ALL") {
        for (const r of REPRESENTATIVE) expect((await broker.authorize(r.cls, `enqueue:${r.type}`)).granted).toBe(false);
      }
    });
  }
});

describe("Part E: read-only external enrichment (EXTERNAL_READ) runs in every mode, incl. Observe", () => {
  for (const p of PROFILES) {
    it(`${p.label}: library.enrich is admitted (a poster fetch mutates nothing external)`, async () => {
      await setProfile(p);
      const broker = makeBroker();
      expect(effectForJob("library.enrich")).toBe("EXTERNAL_READ");
      // Non-effectful by tier, so the admission wrap never even guards it...
      expect(isEffectfulJob("library.enrich")).toBe(false);
      // ...and the broker grants it in every profile, DENY_ALL/Observe included.
      expect((await broker.authorize("EXTERNAL_READ", "enqueue:library.enrich")).granted).toBe(true);
    });
  }
});

describe("Part F: reviewed bookkeeping MAINTENANCE runs in every mode; unreviewed ops stay default-closed", () => {
  for (const p of PROFILES) {
    it(`${p.label}: retention.prune / sessions.cleanup are granted; an unreviewed MAINTENANCE op follows the matrix`, async () => {
      await setProfile(p);
      const broker = makeBroker();
      expect(effectForJob("retention.prune")).toBe("MAINTENANCE");
      expect(effectForJob("sessions.cleanup")).toBe("MAINTENANCE");
      for (const entry of DENY_ALL_MAINTENANCE_INVENTORY) {
        expect(entry.rationale.length, entry.op).toBeGreaterThan(20);
        expect((await broker.authorize("MAINTENANCE", entry.op)).granted, `${p.label}: ${entry.op}`).toBe(true);
      }
      // default-closed: the same class with an op NOT on the reviewed allowlist is denied under DENY_ALL
      expect((await broker.authorize("MAINTENANCE", "job:not.reviewed")).granted).toBe(p.allowed.MAINTENANCE);
    });
  }

  for (const p of PROFILES) {
    it(`${p.label}: the daily backup is reviewed maintenance, its offsite upload follows the matrix`, async () => {
      await setProfile(p);
      const broker = makeBroker();
      // owner decision 2026-11-11: the local snapshot runs in every mode, Observe included
      expect(effectForJob("backup.create")).toBe("MAINTENANCE");
      expect((await broker.authorize("MAINTENANCE", "job:backup.create")).granted).toBe(true);
      // leaving the system is not maintenance: denied under DENY_ALL like every external mutation
      expect((await broker.authorize("EXTERNAL_MUTATION", "backup.offsite-upload")).granted).toBe(p.allowed.EXTERNAL_MUTATION);
    });
  }

  for (const p of PROFILES) {
    it(`${p.label}: the free-space sampler is reviewed maintenance (owner-approved telemetry)`, async () => {
      await setProfile(p);
      const broker = makeBroker();
      expect(effectForJob("storage.sample")).toBe("MAINTENANCE");
      expect((await broker.authorize("MAINTENANCE", "job:storage.sample")).granted).toBe(true);
    });
  }

  for (const p of PROFILES) {
    it(`${p.label}: the library scan is reviewed observation, its unmonitor step follows the matrix`, async () => {
      await setProfile(p);
      const broker = makeBroker();
      // owner decision 2026-11-12: the scan runs in every mode, Observe included
      expect(effectForJob("library.integrity")).toBe("MAINTENANCE");
      expect((await broker.authorize("MAINTENANCE", "job:library.integrity")).granted).toBe(true);
      expect((await broker.authorize("MAINTENANCE", "enqueue:library.integrity")).granted).toBe(true);
      // changing what is followed is not observation: denied under DENY_ALL like every mutation
      expect((await broker.authorize("DB_MUTATE", "library.unmonitor-deleted")).granted).toBe(p.allowed.DB_MUTATE);
    });
  }

  it("the reviewed maintenance inventory is exactly the bookkeeping pruning ops, the approved backup, telemetry and library scan", () => {
    expect(DENY_ALL_MAINTENANCE_INVENTORY.map((entry) => entry.op).sort()).toEqual([
      "enqueue:backup.create",
      "enqueue:library.integrity",
      "enqueue:retention.prune",
      "enqueue:sessions.cleanup",
      "enqueue:storage.sample",
      "job:backup.create",
      "job:library.integrity",
      "job:retention.prune",
      "job:sessions.cleanup",
      "job:storage.sample",
      "route:system.retention.prune",
    ]);
  });
});
