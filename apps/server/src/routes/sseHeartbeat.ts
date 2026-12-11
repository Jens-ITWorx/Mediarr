/** MA021: the interval at which a long-lived SSE stream sends a comment line (default 25 s). */
export const SSE_HEARTBEAT_MS = 25_000;

interface HeartbeatTarget {
  write(chunk: string): unknown;
  readonly writableEnded: boolean;
}

interface HeartbeatTimers {
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
}

const defaultTimers: HeartbeatTimers = {
  setInterval: (fn, ms) => {
    const handle = globalThis.setInterval(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearInterval: (handle) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>),
};

/**
 * MA021: mobile networks and proxies close a stream that stays silent; an SSE comment line keeps it
 * open without delivering an event to the client. Returns a stop function.
 */
export function startSseHeartbeat(
  target: HeartbeatTarget,
  intervalMs: number = SSE_HEARTBEAT_MS,
  timers: HeartbeatTimers = defaultTimers
): () => void {
  let stopped = false;
  const handle = timers.setInterval(() => {
    if (stopped || target.writableEnded) return;
    target.write(`: heartbeat\n\n`);
  }, intervalMs);
  return () => {
    if (stopped) return;
    stopped = true;
    timers.clearInterval(handle);
  };
}
