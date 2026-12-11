import type {
  RecycleBin,
  RecyclePurgeOptions,
  RecyclePurgeReport,
  Recycler,
  ReviewedRecycle,
} from "@mediarr/storage";
import type { RecycleItemsTable } from "@mediarr/database";
import type { EffectBroker } from "./broker.js";

/**
 * V3-C1 — the GUARDED recycle every product path receives instead of the raw {@link RecycleBin}. It
 * authorizes filesystem effects through the {@link EffectBroker} (which evaluates the runtime mode),
 * mints the capability where the low-level mutator requires one, and only then calls the raw bin.
 *
 * Removal is FILESYSTEM_DESTRUCTIVE. Restore is FILESYSTEM_WRITE: it writes the original path but does
 * not destroy user media, and under SHADOW_OBSERVE the broker still denies it. The unified Operations
 * undo surface receives this wrapper, never the raw bin, so restoring cannot bypass the central gate.
 */
export class GuardedRecycleBin implements Recycler {
  constructor(
    private readonly broker: EffectBroker,
    private readonly bin: RecycleBin
  ) {}

  async recycleFile(
    filePath: string,
    reason: string,
    reviewed?: ReviewedRecycle
  ): Promise<RecycleItemsTable> {
    const cap = await this.broker.require("FILESYSTEM_DESTRUCTIVE", `recycle: ${reason}`);
    return this.bin.recycleFile(cap, filePath, reason, reviewed);
  }

  async recoverIntent(intentId: string): Promise<RecycleItemsTable | null> {
    // S7 — finishing a half-done link+unlink move retires a name: only when the mode allows it.
    const grant = await this.broker.authorize("FILESYSTEM_DESTRUCTIVE", "recycle.recover");
    return this.bin.recoverIntent(intentId, grant.granted ? grant.capability : undefined);
  }

  async recycleFileFenced(
    filePath: string,
    reason: string,
    assertActive: () => Promise<void>
  ): Promise<RecycleItemsTable> {
    await assertActive();
    const cap = await this.broker.require("FILESYSTEM_DESTRUCTIVE", `recycle: ${reason}`);
    return this.bin.recycleFile(cap, filePath, reason, undefined, assertActive);
  }

  /** S2 — permanent purge of expired items; FILESYSTEM_DESTRUCTIVE (denied under Safe/DENY_ALL). */
  async purgeExpired(options: RecyclePurgeOptions = {}): Promise<RecyclePurgeReport> {
    const cap = await this.broker.require("FILESYSTEM_DESTRUCTIVE", "recycle.purge");
    return this.bin.purgeExpired(cap, options);
  }

  async restore(id: string): Promise<void> {
    await this.broker.require("FILESYSTEM_WRITE", `recycle.restore:${id}`);
    // S7 — finishing an interrupted link+unlink restore retires a name: destructive authority only.
    const finish = await this.broker.authorize("FILESYSTEM_DESTRUCTIVE", `recycle.restore:${id}`);
    await this.bin.restore(id, finish.granted ? finish.capability : undefined);
  }

  /** Current actor/privacy and runtime policy are re-proven at the actual restore boundary. */
  async restoreFenced(id: string, assertAuthorized: () => Promise<void>): Promise<void> {
    const fence = async () => {
      await assertAuthorized();
      await this.broker.require("FILESYSTEM_WRITE", `recycle.restore:${id}`);
    };
    await fence();
    const finish = await this.broker.authorize("FILESYSTEM_DESTRUCTIVE", `recycle.restore:${id}`);
    await this.bin.restore(id, finish.granted ? finish.capability : undefined, async () => {
      await fence();
      if (finish.granted)
        await this.broker.require("FILESYSTEM_DESTRUCTIVE", `recycle.restore:${id}`);
    });
  }

  async recycleFileReviewedFenced(
    filePath: string,
    reason: string,
    reviewed: ReviewedRecycle,
    assertActive: () => Promise<void>
  ): Promise<RecycleItemsTable> {
    await assertActive();
    const cap = await this.broker.require("FILESYSTEM_DESTRUCTIVE", `recycle: ${reason}`);
    return this.bin.recycleFile(cap, filePath, reason, reviewed, assertActive);
  }
}
