/**
 * Effect capabilities (V3-C1) — the SHARED, dependency-light primitive so low-level infrastructure
 * packages (storage, download-clients, …) can demand a guard-issued capability before performing a
 * side effect. The `EffectBroker` (in apps/server, which knows the runtime mode) is the ONLY minter;
 * this module only defines the token and the fail-closed assertion. Living in one shared module means
 * the authenticity registry (WeakSet) is a single instance that both the minter and every asserter
 * reference — a capability minted by the broker is the same object the low-level mutator validates.
 */

/** The capability classes side effects are grouped under. Modes are evaluated against these centrally. */
export type EffectClass =
  | "READ"
  // Reaches OUT to a third-party API only to READ public data (e.g. TMDB artwork/overview) and cache
  // the result in Mediarr's own DB. It changes nothing in any external system or the user's media, so
  // it is authorized like READ and permitted in every mode — including DENY_ALL/Observe. The trade-off
  // it does carry is privacy: the query is sent to the provider. Never use it for a call that mutates.
  | "EXTERNAL_READ"
  | "DB_MUTATE"
  | "ACQUISITION"
  | "FILESYSTEM_WRITE"
  | "FILESYSTEM_DESTRUCTIVE"
  | "EXTERNAL_MUTATION"
  | "CONFIG_MUTATION"
  | "SCHEDULE"
  // Bounded pruning of Mediarr's OWN bookkeeping rows (expired sessions, aged job/event history,
  // released leases, expired challenges). No media, no filesystem path, no external system. Under
  // DENY_ALL it is granted ONLY for an op on the reviewed maintenance allowlist
  // (apps/server/src/effects/maintenance.ts); every other op of this class stays denied.
  | "MAINTENANCE";

/** A capability of class X also satisfies these weaker required classes (destructive ⊇ write, etc.). */
const CLASS_SATISFIES: Record<EffectClass, EffectClass[]> = {
  READ: ["READ"],
  EXTERNAL_READ: ["EXTERNAL_READ"],
  DB_MUTATE: ["DB_MUTATE"],
  ACQUISITION: ["ACQUISITION"],
  FILESYSTEM_WRITE: ["FILESYSTEM_WRITE"],
  FILESYSTEM_DESTRUCTIVE: ["FILESYSTEM_DESTRUCTIVE", "FILESYSTEM_WRITE"],
  EXTERNAL_MUTATION: ["EXTERNAL_MUTATION"],
  CONFIG_MUTATION: ["CONFIG_MUTATION", "DB_MUTATE"],
  SCHEDULE: ["SCHEDULE"],
  MAINTENANCE: ["MAINTENANCE"],
};

const CAP_BRAND: unique symbol = Symbol("mediarr.effect.capability");

export interface EffectCapability {
  readonly [CAP_BRAND]: true;
  readonly effectClass: EffectClass;
  readonly op: string;
  /** the runtime mode the capability was minted under (audit context; string to stay dependency-light) */
  readonly mode: string;
  /** optional audit context that survives to the low-level mutator */
  readonly actor?: string | null;
  readonly correlationId?: string | null;
  readonly issuedAt: number;
}

/**
 * Authenticity registry: only objects produced by {@link mintCapabilityUnsafe} are members, so a
 * hand-constructed look-alike (even one carrying the brand) is rejected by {@link assertCapability}.
 */
const ISSUED = new WeakSet<object>();

/**
 * INTERNAL — mints a real capability. The architecture test asserts this symbol is imported ONLY by
 * `apps/server/src/effects/broker.ts`. Do not import it elsewhere; doing so is a reviewed, test-failing act.
 */
export function mintCapabilityUnsafe(effectClass: EffectClass, op: string, mode: string, ctx: { actor?: string | null; correlationId?: string | null } = {}): EffectCapability {
  const cap: EffectCapability = Object.freeze({ [CAP_BRAND]: true as const, effectClass, op, mode, actor: ctx.actor ?? null, correlationId: ctx.correlationId ?? null, issuedAt: Date.now() });
  ISSUED.add(cap);
  return cap;
}

export class EffectCapabilityError extends Error {
  readonly code = "EFFECT_CAPABILITY_REQUIRED" as const;
  constructor(message: string) {
    super(message);
    this.name = "EffectCapabilityError";
  }
}

/**
 * Fail-closed gate at the infrastructure boundary: throws unless `cap` is an authentic capability whose
 * class satisfies `required`. Guarded/low-level infra calls this before touching the DB/FS/clients/queue,
 * so a side effect cannot execute without a capability the {@link EffectBroker} minted.
 */
export function assertCapability(cap: EffectCapability | null | undefined, required: EffectClass, op?: string): asserts cap is EffectCapability {
  const label = op ?? required;
  if (!cap || typeof cap !== "object" || (cap as { [CAP_BRAND]?: unknown })[CAP_BRAND] !== true || !ISSUED.has(cap)) {
    throw new EffectCapabilityError(`"${label}" requires a guard-issued ${required} effect capability — none (or a forged one) was supplied`);
  }
  if (!CLASS_SATISFIES[cap.effectClass].includes(required)) {
    throw new EffectCapabilityError(`"${label}" requires a ${required} capability, but a ${cap.effectClass} capability was supplied`);
  }
}
