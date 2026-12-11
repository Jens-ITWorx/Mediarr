/**
 * V3-C1 — the effect-capability primitive now lives in the shared `@mediarr/effects` package so
 * low-level infrastructure packages (storage recycle/executor, download-clients add/remove, …) can
 * demand a capability too. This module re-exports it for the server's existing imports; the internal
 * minter is imported ONLY by `broker.ts` (enforced by `effects-architecture.test.ts`).
 */
export { type EffectClass, type EffectCapability, EffectCapabilityError, assertCapability } from "@mediarr/effects";
