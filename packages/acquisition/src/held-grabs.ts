import type { Db } from "@mediarr/database";
import type { ClientConfig, DownloadClientAdapter } from "@mediarr/download-clients";

/**
 * FE082 — hold grabs while a download client is down (opt-in, default off).
 *
 * With `acquisition.holdGrabsWhileClientDown` = "1" the orchestrator runs the routed client's own
 * connection test right before add(). When it fails, add() is not called: the grab intent is
 * abandoned (inactive, never blocklisted) and a `held_grabs` row is written. The scheduled
 * `acquisition.held-grabs` job queues a fresh `acquire.search` for each held item once its client
 * answers again — the current decision, blocklist and Observe/mode guards then apply as usual, so
 * a stale release is never replayed blindly.
 */
export const HOLD_GRABS_SETTING = "acquisition.holdGrabsWhileClientDown";
export const HELD_GRAB_REASON = "held_client_unavailable";
/** The pre-dispatch probe never delays a grab longer than this. */
export const HOLD_PROBE_TIMEOUT_MS = 5_000;

export async function holdGrabsEnabled(db: Db): Promise<boolean> {
  const row = await db.selectFrom("app_settings").select("value").where("key", "=", HOLD_GRABS_SETTING).executeTakeFirst();
  return row?.value === "1";
}

/** True only when the client's own connection test answered ok within the timeout. */
export async function probeClient(
  adapter: Pick<DownloadClientAdapter, "testConnection">,
  config: ClientConfig,
  timeoutMs = HOLD_PROBE_TIMEOUT_MS
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      adapter.testConnection(config),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
    return result?.ok === true;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
