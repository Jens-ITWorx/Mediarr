import { EffectBroker, type RiskClass } from "./broker.js";
import type { EffectCapability, EffectClass } from "./capability.js";

/**
 * TEST-ONLY. A permissive {@link EffectBroker} whose guard allows every effect, so tests can obtain a
 * REAL broker-minted capability without touching the private raw minter. The `effects-architecture`
 * gate forbids any PRODUCTION file from importing `@mediarr/effects/testing`, so this cannot weaken the
 * production boundary. Prefer `broker.require(class, op)` in tests; `mintTestCapability` is a shorthand.
 */
export function permissiveBroker(mode = "normal"): EffectBroker {
  return new EffectBroker({
    async authorize(_op: string, _risk: RiskClass) {
      return { allowed: true, planOnly: false, reason: "test", mode };
    },
  });
}

/** Shorthand: a genuine broker-minted capability of the given class for tests. */
export function mintTestCapability(effectClass: EffectClass, op = "test", mode = "normal"): Promise<EffectCapability> {
  return permissiveBroker(mode).require(effectClass, op);
}
