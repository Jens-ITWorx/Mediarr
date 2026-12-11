/**
 * Stale-tab recovery (audit W10). After a deploy the old tab still references hashed page chunks
 * that the new build no longer serves; the dynamic import then fails. One reload fetches the new
 * index.html and its chunks. A per-tab marker prevents a reload loop when the failure persists.
 */
const MARKER = "mediarr.chunk-reload-at";
const LOOP_WINDOW_MS = 60_000;

const CHUNK_ERROR_PATTERNS = [
  /Failed to fetch dynamically imported module/i,
  /error loading dynamically imported module/i,
  /Importing a module script failed/i,
  /Loading chunk [\w-]+ failed/i,
  /Unable to preload CSS/i,
  /is not a valid JavaScript MIME type/i,
];

export function isChunkLoadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "ChunkLoadError") return true;
  return CHUNK_ERROR_PATTERNS.some((pattern) => pattern.test(error.message));
}

interface ReloadEnvironment {
  storage: Pick<Storage, "getItem" | "setItem"> | null;
  reload: () => void;
  now: () => number;
}

function browserEnvironment(): ReloadEnvironment {
  let storage: ReloadEnvironment["storage"] = null;
  try {
    storage = window.sessionStorage;
  } catch {
    storage = null;
  }
  return { storage, reload: () => window.location.reload(), now: () => Date.now() };
}

/**
 * Reload the page unless this tab already reloaded for a chunk error within the last minute.
 * Returns true when a reload was started (the caller renders nothing meanwhile).
 */
export function reloadOnceForChunkError(env: ReloadEnvironment = browserEnvironment()): boolean {
  // Without storage the loop guard cannot work: show the error instead of risking a reload loop.
  if (!env.storage) return false;
  try {
    const last = Number(env.storage.getItem(MARKER) ?? "0");
    if (Number.isFinite(last) && env.now() - last < LOOP_WINDOW_MS) return false;
    env.storage.setItem(MARKER, String(env.now()));
  } catch {
    return false;
  }
  env.reload();
  return true;
}
