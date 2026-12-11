import { AsyncLocalStorage } from "node:async_hooks";

/**
 * SN098 — who did it. The signed-in person whose request is being served, carried through the
 * async call chain so that a job or grab created on their behalf records them as its actor, without
 * threading a user id through every service signature.
 *
 * The server enters a context per authenticated request; the job engine re-enters the job's own
 * actor (or none) around every handler, so follow-up work inherits the person who started it and
 * scheduled work stays "the system". Nothing else may enter a context.
 */
interface ActorStore {
  userId: string | null;
}

const storage = new AsyncLocalStorage<ActorStore>();

/** The signed-in person behind the current call chain, or null for system work. */
export function currentActorId(): string | null {
  return storage.getStore()?.userId ?? null;
}

/** Run `fn` on behalf of `userId` (null = the system). */
export function runAsActor<T>(userId: string | null, fn: () => T): T {
  return storage.run({ userId }, fn);
}
