import type { ApiMessageDescriptor } from "@mediarr/contracts/core";
import { type EffectCapability, type EffectClass } from "./capability.js";
// V3-C1 / V4-C1d: the RAW minter is imported ONLY here, INSIDE the @mediarr/effects package. It is
// no longer a public package export (the `./capability` subpath is removed), so a normal production
// package cannot resolve it at all — the EffectBroker is the single, structurally-enforced minter.
import { mintCapabilityUnsafe } from "./capability.js";

/** The MutationGuard risk classes the broker maps effect classes onto. */
export type RiskClass = "read" | "acquire" | "mutate" | "destructive" | "schedule" | "maintenance";

/** The decision the guard returns; `mode` is the runtime mode (string to keep effects dependency-light). */
export interface MutationDecisionLike {
  allowed: boolean;
  planOnly: boolean;
  reason: string;
  reasonMessage?: ApiMessageDescriptor | undefined;
  mode: string;
}

/** The minimal guard contract the broker needs — the runtime injects the real MutationGuard. */
export interface MutationGuardLike {
  authorize(op: string, riskClass: RiskClass): Promise<MutationDecisionLike>;
}

/**
 * The EffectBroker is the ONLY place a capability is minted (V3-C1). Every effect class maps to a
 * MutationGuard risk class; the broker asks the guard and mints a capability only on `allowed`. Under
 * DENY_ALL / Safe / Drain / Paused the guard denies and no capability exists, so the downstream guarded
 * infra cannot run — enforcement is centralized here, not scattered across call sites. Living in the
 * effects package (with the private minter) makes the broker the SOLE minter by module resolution.
 */
const EFFECT_RISK: Record<EffectClass, RiskClass> = {
  READ: "read",
  // A read-only external fetch carries no mutation risk, so it is authorized as a read in every mode.
  EXTERNAL_READ: "read",
  DB_MUTATE: "mutate",
  ACQUISITION: "acquire",
  FILESYSTEM_WRITE: "mutate",
  FILESYSTEM_DESTRUCTIVE: "destructive",
  EXTERNAL_MUTATION: "mutate",
  CONFIG_MUTATION: "mutate",
  SCHEDULE: "schedule",
  // Own-bookkeeping pruning: allowed in every mode, and under DENY_ALL only for reviewed ops.
  MAINTENANCE: "maintenance",
};

export type EffectGrant =
  | { granted: true; capability: EffectCapability; mode: string }
  | { granted: false; planOnly: boolean; reason: string; reasonMessage?: ApiMessageDescriptor | undefined; mode: string };

export class EffectDeniedError extends Error {
  readonly code = "EFFECT_DENIED" as const;
  constructor(
    readonly effectClass: EffectClass,
    readonly op: string,
    readonly reason: string,
    readonly mode: string,
    readonly planOnly: boolean,
    readonly reasonMessage?: ApiMessageDescriptor
  ) {
    super(`effect ${effectClass} "${op}" denied in ${mode} mode: ${reason}`);
    this.name = "EffectDeniedError";
  }
}

export class EffectBroker {
  constructor(private readonly guard: MutationGuardLike) {}

  /** Central authorization: guard decision → a minted capability (allowed) or a denial (fail-closed). */
  async authorize(effectClass: EffectClass, op: string): Promise<EffectGrant> {
    const decision = await this.guard.authorize(op, EFFECT_RISK[effectClass]);
    if (!decision.allowed) {
      return { granted: false, planOnly: decision.planOnly, reason: decision.reason, mode: decision.mode,
        ...(decision.reasonMessage ? { reasonMessage: decision.reasonMessage } : {}) };
    }
    return { granted: true, capability: mintCapabilityUnsafe(effectClass, op, decision.mode), mode: decision.mode };
  }

  /**
   * Convenience for call sites that treat denial as a hard stop: returns the capability or throws
   * {@link EffectDeniedError}. Callers that must degrade to plan-only should use {@link authorize}.
   */
  async require(effectClass: EffectClass, op: string): Promise<EffectCapability> {
    const grant = await this.authorize(effectClass, op);
    if (!grant.granted) throw new EffectDeniedError(effectClass, op, grant.reason, grant.mode, grant.planOnly, grant.reasonMessage);
    return grant.capability;
  }
}
