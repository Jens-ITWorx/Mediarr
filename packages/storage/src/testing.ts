import { mintTestCapability } from "@mediarr/effects/testing";
import type { EffectCapability } from "@mediarr/effects";
import type { RecycleBin, Recycler } from "./recycle.js";
import type { DomainImportAuthority } from "./domain-import-completion.js";

/** TEST-ONLY explicit metadata authority for durable domain-completion fixture admission. */
export function testDomainImportAuthority(): DomainImportAuthority {
  return { authorizeMutation: () => mintTestCapability("DB_MUTATE", "test.domain-import.complete") };
}

/**
 * TEST-ONLY: wrap a raw {@link RecycleBin} as a {@link Recycler}, obtaining a FILESYSTEM_DESTRUCTIVE
 * capability from a permissive test EffectBroker (V4-C1d — the raw minter is no longer importable).
 * Production code obtains a Recycler ONLY from the server's `GuardedRecycleBin` (which mints via the
 * real EffectBroker after MutationGuard authorization). The architecture test forbids importing
 * `@mediarr/storage/testing` (and `@mediarr/effects/testing`) from production code.
 */
export function testRecycler(bin: RecycleBin): Recycler {
  return {
    recycleFile: async (filePath, reason, reviewed) =>
      bin.recycleFile(
        await mintTestCapability("FILESYSTEM_DESTRUCTIVE", "test.recycle"),
        filePath,
        reason,
        reviewed
      ),
    recoverIntent: async (id) => bin.recoverIntent(id),
    recycleFileFenced: async (filePath, reason, assertActive) =>
      bin.recycleFile(
        await mintTestCapability("FILESYSTEM_DESTRUCTIVE", "test.recycle"),
        filePath,
        reason,
        undefined,
        assertActive
      ),
    restore: async (id) => bin.restore(id),
    recycleFileReviewedFenced: async (filePath, reason, reviewed, assertActive) =>
      bin.recycleFile(
        await mintTestCapability("FILESYSTEM_DESTRUCTIVE", "test.recycle"),
        filePath,
        reason,
        reviewed,
        assertActive
      ),
  };
}

/** TEST-ONLY: a FILESYSTEM_WRITE authorizer for `ImportExecutor` — always grants (via the test broker).
 * Production supplies a broker-bound authorizer that re-evaluates the runtime mode. */
export function testWriteAuthorizer(): () => Promise<EffectCapability | null> {
  return async () => mintTestCapability("FILESYSTEM_WRITE", "test.import");
}

/** TEST-ONLY: a FILESYSTEM_DESTRUCTIVE authorizer for `Quarantine` — always grants (via the test
 * broker). Production supplies a broker-bound authorizer that re-evaluates the runtime mode, so
 * Safe Mode / Observe yields no capability and quarantine degrades to a plan. */
export function testDestructiveAuthorizer(): () => Promise<EffectCapability | null> {
  return async () => mintTestCapability("FILESYSTEM_DESTRUCTIVE", "test.quarantine");
}
