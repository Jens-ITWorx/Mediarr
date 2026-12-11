import { describe, expect, it } from "vitest";
import type { RuntimeMode } from "@mediarr/database";
import { MutationGuard, type ModeSemantics, type RuntimeModeService } from "../services/operations.js";
import { EffectBroker, EffectDeniedError } from "./broker.js";
import { GuardedDownloadClient, GuardedJobs, GuardedRecycle } from "./guarded.js";
import { assertCapability, EffectCapabilityError, type EffectCapability } from "./capability.js";

/**
 * V3-C1 — the effect-capability core. These prove the STRUCTURAL guarantees the third review demanded:
 * capabilities are unforgeable, guarded infra fails closed without one, the broker is the only minter,
 * and DENY_ALL / mode semantics are enforced centrally (not per call site).
 */

const SEMANTICS: Record<RuntimeMode, Omit<ModeSemantics, "mode">> = {
  normal: { allowsNewAcquisition: true, allowsBackground: true, allowsDestructive: true, allowsNewWork: true, impact: [] },
  paused: { allowsNewAcquisition: false, allowsBackground: true, allowsDestructive: true, allowsNewWork: true, impact: [] },
  maintenance: { allowsNewAcquisition: false, allowsBackground: false, allowsDestructive: true, allowsNewWork: true, impact: [] },
  safe: { allowsNewAcquisition: true, allowsBackground: true, allowsDestructive: false, allowsNewWork: true, impact: [] },
  drain: { allowsNewAcquisition: false, allowsBackground: false, allowsDestructive: true, allowsNewWork: false, impact: [] },
};

const guardFor = (mode: RuntimeMode, denyAll = false): MutationGuard => {
  const modes = {
    get: async () => mode,
    semantics: async (m?: RuntimeMode) => ({ mode: m ?? mode, ...SEMANTICS[m ?? mode] }),
  } as unknown as RuntimeModeService;
  return new MutationGuard(modes, async () => denyAll);
};

describe("EffectCapability — unforgeable, fail-closed", () => {
  it("rejects a hand-forged look-alike capability (not from the broker)", () => {
    const forged = { effectClass: "FILESYSTEM_DESTRUCTIVE", op: "recycle", mode: "normal", issuedAt: Date.now() } as unknown as EffectCapability;
    expect(() => assertCapability(forged, "FILESYSTEM_DESTRUCTIVE")).toThrow(EffectCapabilityError);
  });

  it("guarded infra throws without any capability", async () => {
    const jobs = new GuardedJobs({ enqueue: async () => "j1" });
    // @ts-expect-error — deliberately omitting the capability to prove the runtime fence
    await expect(jobs.enqueue(undefined, "hunt.tick", null)).rejects.toBeInstanceOf(EffectCapabilityError);
  });

  it("a capability for a weaker class does NOT satisfy a stronger required class", async () => {
    const broker = new EffectBroker(guardFor("normal"));
    const grant = await broker.authorize("FILESYSTEM_WRITE", "place");
    if (!grant.granted) throw new Error("expected grant");
    // recycle requires FILESYSTEM_DESTRUCTIVE; a FILESYSTEM_WRITE capability must not satisfy it
    const recycle = new GuardedRecycle({ recycleFile: async () => ({}) });
    await expect(recycle.recycleFile(grant.capability, "/x", "r")).rejects.toBeInstanceOf(EffectCapabilityError);
  });
});

describe("EffectBroker — the only minter; central mode/DENY_ALL enforcement", () => {
  it("mints a capability the guarded infra accepts (happy path)", async () => {
    const broker = new EffectBroker(guardFor("normal"));
    const cap = await broker.require("SCHEDULE", "enqueue:hunt.tick");
    let called = "";
    const jobs = new GuardedJobs({ enqueue: async (t) => ((called = t), "j1") });
    expect(await jobs.enqueue(cap, "hunt.tick", null)).toBe("j1");
    expect(called).toBe("hunt.tick");
  });

  it("DENY_ALL denies EVERY effectful class and allows READ", async () => {
    const broker = new EffectBroker(guardFor("normal", /*denyAll*/ true));
    for (const cls of ["DB_MUTATE", "ACQUISITION", "FILESYSTEM_WRITE", "FILESYSTEM_DESTRUCTIVE", "EXTERNAL_MUTATION", "CONFIG_MUTATION", "SCHEDULE"] as const) {
      const grant = await broker.authorize(cls, `op:${cls}`);
      expect(grant.granted).toBe(false);
    }
    expect((await broker.authorize("READ", "read")).granted).toBe(true);
  });

  it("Safe mode denies destructive but allows mutate/acquire/schedule", async () => {
    const broker = new EffectBroker(guardFor("safe"));
    expect((await broker.authorize("FILESYSTEM_DESTRUCTIVE", "recycle")).granted).toBe(false);
    expect((await broker.authorize("DB_MUTATE", "update")).granted).toBe(true);
    expect((await broker.authorize("ACQUISITION", "search")).granted).toBe(true);
    expect((await broker.authorize("SCHEDULE", "enqueue")).granted).toBe(true);
  });

  it("Drain mode admits no new work (schedule/acquire) but existing mutate is allowed", async () => {
    const broker = new EffectBroker(guardFor("drain"));
    expect((await broker.authorize("SCHEDULE", "enqueue")).granted).toBe(false);
    expect((await broker.authorize("ACQUISITION", "search")).granted).toBe(false);
    expect((await broker.authorize("DB_MUTATE", "update")).granted).toBe(true);
  });

  it("Paused mode suppresses new acquisition but not scheduling of non-acquire work", async () => {
    const broker = new EffectBroker(guardFor("paused"));
    expect((await broker.authorize("ACQUISITION", "search")).granted).toBe(false);
    expect((await broker.authorize("SCHEDULE", "enqueue")).granted).toBe(true);
  });

  it("require() throws EffectDeniedError (not a silent skip) on denial", async () => {
    const broker = new EffectBroker(guardFor("normal", true));
    await expect(broker.require("FILESYSTEM_DESTRUCTIVE", "recycle")).rejects.toBeInstanceOf(EffectDeniedError);
  });

  it("a download dispatch requires an ACQUISITION capability", async () => {
    const broker = new EffectBroker(guardFor("normal"));
    const client = new GuardedDownloadClient({ add: async () => ({ externalId: "abc" }) });
    const cap = await broker.require("ACQUISITION", "download.add");
    expect(await client.add(cap, {}, {})).toEqual({ externalId: "abc" });
    // a SCHEDULE capability must not authorize an external download add
    const wrong = await broker.require("SCHEDULE", "enqueue");
    await expect(client.add(wrong, {}, {})).rejects.toBeInstanceOf(EffectCapabilityError);
  });
});
