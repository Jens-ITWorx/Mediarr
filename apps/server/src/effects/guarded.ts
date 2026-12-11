import { assertCapability, type EffectCapability } from "./capability.js";

/**
 * Guarded infrastructure wrappers (V3-C1). Each wrapper demands a capability of the right class before
 * touching real infrastructure and fails closed otherwise. Routes/jobs receive these wrappers instead
 * of raw infra, so the ONLY way to enqueue a job, recycle a file, or dispatch to a download client is
 * to first obtain a capability from the {@link EffectBroker} (which required a MutationGuard allow).
 *
 * The infra is described by minimal structural interfaces so this module stays decoupled and directly
 * unit-testable, and so the same wrapper works over the real infra and over test doubles.
 */

export interface EnqueueLike {
  enqueue(type: string, payload: unknown, options?: Record<string, unknown>): Promise<string>;
}

/** SCHEDULE: enqueuing effectful background work. */
export class GuardedJobs {
  constructor(private readonly engine: EnqueueLike) {}
  async enqueue(cap: EffectCapability, type: string, payload: unknown, options?: Record<string, unknown>): Promise<string> {
    assertCapability(cap, "SCHEDULE", `enqueue:${type}`);
    return this.engine.enqueue(type, payload, options);
  }
}

export interface RecycleLike {
  recycleFile(filePath: string, reason: string): Promise<unknown>;
}

/** FILESYSTEM_DESTRUCTIVE: soft-deleting a real file into the recycle bin. */
export class GuardedRecycle {
  constructor(private readonly bin: RecycleLike) {}
  async recycleFile(cap: EffectCapability, filePath: string, reason: string): Promise<unknown> {
    assertCapability(cap, "FILESYSTEM_DESTRUCTIVE", "recycle");
    return this.bin.recycleFile(filePath, reason);
  }
}

export interface DownloadAdapterLike {
  add(cap: EffectCapability, config: unknown, input: unknown): Promise<unknown>;
  remove?(cap: EffectCapability, config: unknown, externalId: string, options: { deleteData: boolean }): Promise<void>;
  pause?(cap: EffectCapability, config: unknown, externalId: string): Promise<void>;
  resume?(cap: EffectCapability, config: unknown, externalId: string): Promise<void>;
  setPriority?(cap: EffectCapability, config: unknown, externalId: string, priority: "top" | "normal"): Promise<void>;
}

/** ACQUISITION / EXTERNAL_MUTATION: dispatching to (or mutating) an external download client. */
export class GuardedDownloadClient {
  constructor(private readonly adapter: DownloadAdapterLike) {}
  async add(cap: EffectCapability, config: unknown, input: unknown): Promise<unknown> {
    assertCapability(cap, "ACQUISITION", "download.add");
    return this.adapter.add(cap, config, input);
  }
  async remove(cap: EffectCapability, config: unknown, externalId: string, options: { deleteData: boolean }): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.remove");
    if (!this.adapter.remove) throw new Error("adapter does not support remove");
    return this.adapter.remove(cap, config, externalId, options);
  }
  async pause(cap: EffectCapability, config: unknown, externalId: string): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.pause");
    if (!this.adapter.pause) throw new Error("adapter does not support pause");
    return this.adapter.pause(cap, config, externalId);
  }
  async resume(cap: EffectCapability, config: unknown, externalId: string): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.resume");
    if (!this.adapter.resume) throw new Error("adapter does not support resume");
    return this.adapter.resume(cap, config, externalId);
  }
  async setPriority(cap: EffectCapability, config: unknown, externalId: string, priority: "top" | "normal"): Promise<void> {
    assertCapability(cap, "EXTERNAL_MUTATION", "download.setPriority");
    if (!this.adapter.setPriority) throw new Error("adapter does not support setPriority");
    return this.adapter.setPriority(cap, config, externalId, priority);
  }
}
