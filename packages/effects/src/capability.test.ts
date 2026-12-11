import { describe, it, expect } from "vitest";
import { assertCapability, EffectCapabilityError, type EffectCapability, type EffectClass } from "./index.js";
import { mintCapabilityUnsafe } from "./capability.js";

/**
 * V3-C1 — unit tests for the effect-capability primitive, the security root of the whole
 * effect-broker architecture. If any of these regress, a side effect could execute without a
 * broker-issued capability, or a weaker capability could authorize a stronger operation.
 */
describe("effect capability — authenticity (unforgeability)", () => {
  it("accepts a genuinely minted capability for its own class", () => {
    const cap = mintCapabilityUnsafe("FILESYSTEM_WRITE", "test.write", "normal");
    expect(() => assertCapability(cap, "FILESYSTEM_WRITE", "test.write")).not.toThrow();
  });

  it("rejects null / undefined (fail closed — the default absence of a capability)", () => {
    expect(() => assertCapability(null, "FILESYSTEM_WRITE", "op")).toThrow(EffectCapabilityError);
    expect(() => assertCapability(undefined, "DB_MUTATE", "op")).toThrow(EffectCapabilityError);
  });

  it("rejects a hand-built look-alike that carries every visible field (not in the ISSUED registry)", () => {
    // an attacker cannot forge one from the public shape: the brand symbol is module-private and the
    // WeakSet membership is unreachable, so a structural clone is rejected.
    const forged = {
      effectClass: "FILESYSTEM_DESTRUCTIVE" as EffectClass,
      op: "evil.delete",
      mode: "normal",
      actor: null,
      correlationId: null,
      issuedAt: Date.now(),
    } as unknown as EffectCapability;
    expect(() => assertCapability(forged, "FILESYSTEM_WRITE", "op")).toThrow(/forged one/);
  });

  it("rejects a clone of a real capability (spread breaks WeakSet identity)", () => {
    const real = mintCapabilityUnsafe("FILESYSTEM_WRITE", "test.write", "normal");
    const clone = { ...real } as EffectCapability; // same fields, new object → not in ISSUED
    expect(() => assertCapability(clone, "FILESYSTEM_WRITE", "op")).toThrow(EffectCapabilityError);
  });

  it("rejects primitives and functions supplied where a capability is required", () => {
    for (const bad of [42, "cap", true, () => "FILESYSTEM_WRITE"]) {
      expect(() => assertCapability(bad as unknown as EffectCapability, "FILESYSTEM_WRITE", "op")).toThrow(EffectCapabilityError);
    }
  });
});

describe("effect capability — the CLASS_SATISFIES lattice (no privilege escalation)", () => {
  it("a FILESYSTEM_WRITE capability does NOT authorize a FILESYSTEM_DESTRUCTIVE op (write ⊉ delete)", () => {
    const write = mintCapabilityUnsafe("FILESYSTEM_WRITE", "import.execute", "normal");
    expect(() => assertCapability(write, "FILESYSTEM_DESTRUCTIVE", "recycle.delete")).toThrow(
      /requires a FILESYSTEM_DESTRUCTIVE capability, but a FILESYSTEM_WRITE capability was supplied/
    );
  });

  it("a FILESYSTEM_DESTRUCTIVE capability DOES satisfy a FILESYSTEM_WRITE op (delete ⊇ write)", () => {
    const destructive = mintCapabilityUnsafe("FILESYSTEM_DESTRUCTIVE", "recycle", "normal");
    expect(() => assertCapability(destructive, "FILESYSTEM_WRITE", "import.execute")).not.toThrow();
    expect(() => assertCapability(destructive, "FILESYSTEM_DESTRUCTIVE", "recycle")).not.toThrow();
  });

  it("CONFIG_MUTATION satisfies DB_MUTATE, but a plain DB_MUTATE cap cannot perform a CONFIG_MUTATION op", () => {
    const config = mintCapabilityUnsafe("CONFIG_MUTATION", "settings.write", "normal");
    expect(() => assertCapability(config, "DB_MUTATE", "db.write")).not.toThrow();
    const db = mintCapabilityUnsafe("DB_MUTATE", "db.write", "normal");
    expect(() => assertCapability(db, "CONFIG_MUTATION", "settings.write")).toThrow(EffectCapabilityError);
  });

  it("distinct classes never cross-authorize (ACQUISITION ⊬ EXTERNAL_MUTATION, READ ⊬ DB_MUTATE, …)", () => {
    const pairs: [EffectClass, EffectClass][] = [
      ["ACQUISITION", "EXTERNAL_MUTATION"],
      ["EXTERNAL_MUTATION", "ACQUISITION"],
      ["READ", "DB_MUTATE"],
      ["READ", "FILESYSTEM_WRITE"],
      ["SCHEDULE", "ACQUISITION"],
      ["DB_MUTATE", "FILESYSTEM_WRITE"],
    ];
    for (const [held, required] of pairs) {
      const cap = mintCapabilityUnsafe(held, `op.${held}`, "normal");
      expect(() => assertCapability(cap, required, `need.${required}`)).toThrow(EffectCapabilityError);
    }
  });

  it("every class satisfies itself (the reflexive floor)", () => {
    const classes: EffectClass[] = ["READ", "EXTERNAL_READ", "DB_MUTATE", "ACQUISITION", "FILESYSTEM_WRITE", "FILESYSTEM_DESTRUCTIVE", "EXTERNAL_MUTATION", "CONFIG_MUTATION", "SCHEDULE", "MAINTENANCE"];
    for (const c of classes) {
      const cap = mintCapabilityUnsafe(c, `op.${c}`, "normal");
      expect(() => assertCapability(cap, c, `self.${c}`)).not.toThrow();
    }
  });
});

describe("effect capability — audit context + immutability", () => {
  it("carries op/mode/actor/correlationId and is frozen (cannot be mutated after minting)", () => {
    const cap = mintCapabilityUnsafe("ACQUISITION", "download.add", "maintenance", { actor: "user:1", correlationId: "corr-9" });
    expect(cap.effectClass).toBe("ACQUISITION");
    expect(cap.op).toBe("download.add");
    expect(cap.mode).toBe("maintenance");
    expect(cap.actor).toBe("user:1");
    expect(cap.correlationId).toBe("corr-9");
    expect(Object.isFrozen(cap)).toBe(true);
    expect(() => {
      (cap as unknown as { effectClass: string }).effectClass = "FILESYSTEM_DESTRUCTIVE";
    }).toThrow(TypeError); // frozen — a capability cannot be upgraded in place
    expect(cap.effectClass).toBe("ACQUISITION");
  });

  it("defaults actor/correlationId to null when no context is given", () => {
    const cap = mintCapabilityUnsafe("READ", "list", "normal");
    expect(cap.actor).toBeNull();
    expect(cap.correlationId).toBeNull();
  });
});
