// V4-C1d: the EffectBroker AND the raw capability minter now live inside @mediarr/effects. The minter
// is a module PRIVATE to that package (no `./capability` export any more), so the broker is the sole
// minter by MODULE RESOLUTION — a normal production package can no longer import the minter at all.
// This shim keeps the server's existing `./broker.js` imports (guardedRecycle, index, runtime) stable.
export { EffectBroker, EffectDeniedError, type EffectGrant } from "@mediarr/effects";
