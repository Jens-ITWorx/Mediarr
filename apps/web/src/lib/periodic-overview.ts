import type { QueryClient } from "@tanstack/react-query";
import { api } from "./api.js";
import { createRequestId } from "./request-id.js";
import { noteOverviewRestored } from "./query-persist.js";
import { previewRole, subscribePreviewRole } from "./view-as-role.js";
import {
  clearPeriodicOverviewStorage,
  putOverviewRecord,
  readOverviewRecord,
} from "./periodic-overview-store.js";
import {
  PERIODIC_CONFIG_KEY,
  PERIODIC_INTERVAL,
  PERIODIC_TAG,
  overviewRecordKey,
  periodicConfigSchema,
  periodicOverviewQueries,
  publicOverviewScope,
  readPeriodicSnapshot,
  sameOverviewScope,
  type OverviewScope,
  type PeriodicOverviewConfig,
} from "./periodic-overview-core.js";
export type PeriodicPhase =
  | "checking"
  | "ready"
  | "unsupported"
  | "install-required"
  | "insecure"
  | "permission-needed"
  | "permission-denied"
  | "unavailable"
  | "private-scope"
  | "signed-out"
  | "role-preview";
export interface PeriodicOverviewState {
  phase: PeriodicPhase;
  enabled: boolean | null;
  busy: boolean;
  hasPreference: boolean;
  lastUpdatedAt: number | null;
  lastFailure: string | null;
}
type Manager = {
  getTags: () => Promise<string[]>;
  register: (tag: string, options: { minInterval: number }) => Promise<void>;
  unregister: (tag: string) => Promise<void>;
};
type Registration = ServiceWorkerRegistration & { periodicSync?: Manager };
let client: QueryClient | null = null,
  generation = 0,
  queue: Promise<unknown> = Promise.resolve(),
  lastScope: OverviewScope | null | undefined,
  consumed = "",
  foreignWitness = "";
let state: PeriodicOverviewState = {
  phase: "checking",
  enabled: null,
  busy: false,
  hasPreference: false,
  lastUpdatedAt: null,
  lastFailure: null,
};
const listeners = new Set<() => void>();
export const subscribePeriodicOverview = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const periodicOverviewState = () => state;
const serverState: PeriodicOverviewState = {
  phase: "unsupported",
  enabled: false,
  busy: false,
  hasPreference: false,
  lastUpdatedAt: null,
  lastFailure: null,
};
export const periodicOverviewServerState = () => serverState;
function publish(patch: Partial<PeriodicOverviewState>) {
  const next = { ...state, ...patch };
  if (JSON.stringify(next) === JSON.stringify(state)) return;
  state = next;
  for (const listener of listeners) listener();
}
function localScope(): OverviewScope | null {
  const read = client?.getQueryState(["session"]);
  return read?.status === "success" &&
    read.fetchStatus === "idle" &&
    !read.isInvalidated &&
    previewRole() === null
    ? publicOverviewScope(read.data)
    : null;
}
function active(version: number, scope: OverviewScope) {
  return version === generation && sameOverviewScope(localScope(), scope) && previewRole() === null;
}
function enqueue(task: (version: number) => Promise<void>): Promise<void> {
  const version = ++generation;
  const result = queue.catch(() => undefined).then(() => task(version));
  queue = result.catch(() => undefined);
  return result;
}
async function registration(): Promise<Registration | null> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  try {
    return ((await navigator.serviceWorker.getRegistration()) as Registration | undefined) ?? null;
  } catch {
    return null;
  }
}
async function workerProtocol(worker: ServiceWorker | null): Promise<boolean> {
  if (!worker || typeof MessageChannel === "undefined") return false;
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    let done = false;
    const finish = (value: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      channel.port1.close();
      channel.port2.close();
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), 1500);
    channel.port1.onmessage = (event) => finish(event.data?.protocol === 1);
    try {
      worker.postMessage({ type: "MEDIARR_OVERVIEW_PROTOCOL" }, [channel.port2]);
    } catch {
      finish(false);
    }
  });
}
async function capability(reg: Registration | null): Promise<PeriodicPhase> {
  if (typeof window === "undefined" || !window.isSecureContext) return "insecure";
  if (!reg?.periodicSync) return "unsupported";
  if (!window.matchMedia("(display-mode: standalone)").matches) return "install-required";
  try {
    const permission = await navigator.permissions.query({
      name: "periodic-background-sync" as PermissionName,
    });
    if (permission.state === "denied") return "permission-denied";
    if (permission.state !== "granted") return "permission-needed";
  } catch {
    return "unsupported";
  }
  return (await workerProtocol(reg.active)) ? "ready" : "unavailable";
}
async function unregister(reg?: Registration | null) {
  try {
    await (reg ?? (await registration()))?.periodicSync?.unregister(PERIODIC_TAG);
  } catch {
    /* No reads occur without the locally stored opt-in, even if the browser keeps a tag. */
  }
}
async function inspect(version: number): Promise<void> {
  if (version !== generation || !client) return;
  const scope = localScope();
  if (!scope) {
    const raw = client.getQueryData<{ user?: unknown; features?: { adult?: boolean } } | null>([
        "session",
      ]),
      read = client.getQueryState(["session"]);
    const known = read?.status === "success" && read.fetchStatus === "idle" && !read.isInvalidated;
    if (known) {
      await clearPeriodicOverviewStorage();
      await unregister();
      lastScope = null;
      consumed = "";
    }
    if (version !== generation) return;
    publish({
      phase:
        previewRole() !== null
          ? "role-preview"
          : raw?.features?.adult === true
            ? "private-scope"
            : known
              ? "signed-out"
              : "checking",
      enabled: known ? false : null,
      hasPreference: false,
      lastUpdatedAt: null,
      lastFailure: null,
      busy: false,
    });
    return;
  }
  if (lastScope && !sameOverviewScope(lastScope, scope)) {
    await clearPeriodicOverviewStorage();
    await unregister();
    consumed = "";
  }
  lastScope = scope;
  if (!active(version, scope)) return;
  const raw = await readOverviewRecord(PERIODIC_CONFIG_KEY);
  if (!active(version, scope)) return;
  if (raw === null) {
    publish({
      phase: "unavailable",
      enabled: null,
      busy: false,
      hasPreference: false,
      lastUpdatedAt: null,
    });
    return;
  }
  const parsed = periodicConfigSchema.safeParse(raw);
  let config = parsed.success ? parsed.data : null;
  if (config && !sameOverviewScope(config.scope, scope)) {
    const witness = JSON.stringify([config.nonce, scope]);
    if (foreignWitness !== witness) {
      foreignWitness = witness;
      await client.refetchQueries({ queryKey: ["session"], exact: true });
      return;
    }
    if (!active(version, scope)) return;
    await clearPeriodicOverviewStorage();
    await unregister();
    consumed = "";
    config = null;
  }
  const reg = await registration(),
    phase = await capability(reg);
  if (!active(version, scope)) return;
  if (phase !== "ready") {
    publish({
      phase,
      enabled: phase === "unavailable" ? null : false,
      hasPreference: config !== null,
      lastUpdatedAt: null,
      busy: false,
    });
    return;
  }
  let tags: string[];
  try {
    tags = await reg!.periodicSync!.getTags();
  } catch {
    publish({ phase: "unavailable", enabled: null, busy: false });
    return;
  }
  if (!active(version, scope)) return;
  const enabled = config !== null && tags.includes(PERIODIC_TAG),
    rawSnapshot = config ? await readOverviewRecord(overviewRecordKey(scope)) : undefined,
    snapshot = config && rawSnapshot !== null ? readPeriodicSnapshot(rawSnapshot, scope) : null;
  if (!active(version, scope)) return;
  publish({
    phase: "ready",
    enabled,
    hasPreference: config !== null,
    busy: false,
    lastUpdatedAt: snapshot?.savedAt ?? null,
    lastFailure:
      config?.lastAttempt?.state === "failed" ? (config.lastAttempt.reason ?? "network") : null,
  });
  if (enabled && snapshot && snapshot.nonce === config!.nonce) {
    const key = `${snapshot.nonce}:${snapshot.savedAt}`;
    if (key !== consumed) {
      // Another tab may have changed the cookie while this tab still holds a cached session.
      // A background receipt never promotes that cached session into fresh read authority.
      let liveScope: OverviewScope | null;
      try {
        liveScope = publicOverviewScope(await api<unknown>("/auth/session", { cache: "no-store" }));
      } catch {
        if (active(version, scope)) publish({ lastFailure: "unavailable" });
        return;
      }
      if (!active(version, scope)) return;
      if (!sameOverviewScope(liveScope, scope)) {
        await clearPeriodicOverviewStorage();
        await unregister();
        void client.invalidateQueries({ queryKey: ["session"], exact: true });
        publish({ enabled: null, lastUpdatedAt: null, lastFailure: "unavailable" });
        return;
      }
      consumed = key;
      let restored = false;
      for (const row of periodicOverviewQueries(snapshot)) {
        const current = client.getQueryState(row.key);
        if (current && current.dataUpdatedAt > snapshot.savedAt) continue;
        client.setQueryData(row.key, row.data, { updatedAt: 0 });
        void client.invalidateQueries({ queryKey: row.key, exact: true, refetchType: "none" });
        restored = true;
      }
      if (restored) noteOverviewRestored(snapshot.savedAt);
    }
  }
}
export function checkPeriodicOverview(): Promise<void> {
  return enqueue(inspect);
}
export function setPeriodicOverviewEnabled(enabled: boolean): Promise<void> {
  return enqueue(async (version) => {
    publish({ busy: true, lastFailure: null });
    try {
      if (!enabled) {
        const cleared = await clearPeriodicOverviewStorage();
        await unregister();
        consumed = "";
        if (version !== generation) return;
        if (cleared !== true) {
          publish({ phase: "unavailable", enabled: null, busy: false, lastFailure: "storage" });
          return;
        }
        await inspect(version);
        return;
      }
      const expected = localScope();
      if (!expected || !client) throw new Error();
      const before = publicOverviewScope(
        await api<unknown>("/auth/session", { cache: "no-store" })
      );
      if (!active(version, expected) || !sameOverviewScope(before, expected)) throw new Error();
      const reg = await registration();
      if ((await capability(reg)) !== "ready" || !active(version, expected)) throw new Error();
      const config: PeriodicOverviewConfig = {
        version: 1,
        enabled: true,
        scope: expected,
        nonce: createRequestId(),
      };
      if ((await clearPeriodicOverviewStorage()) !== true || !active(version, expected))
        throw new Error();
      if (
        (await putOverviewRecord(PERIODIC_CONFIG_KEY, config, () => active(version, expected))) !==
        true
      )
        throw new Error();
      await reg!.periodicSync!.register(PERIODIC_TAG, { minInterval: PERIODIC_INTERVAL });
      const after = publicOverviewScope(await api<unknown>("/auth/session", { cache: "no-store" }));
      if (!active(version, expected) || !sameOverviewScope(before, after)) {
        await clearPeriodicOverviewStorage();
        await unregister(reg);
        void client.invalidateQueries({ queryKey: ["session"], exact: true });
        throw new Error();
      }
      await inspect(version);
    } catch {
      await clearPeriodicOverviewStorage();
      await unregister();
      if (version !== generation) return;
      publish({ phase: "unavailable", enabled: null, busy: false, lastFailure: "unavailable" });
    }
  });
}
export function startPeriodicOverview(qc: QueryClient): void {
  if (
    client ||
    typeof window === "undefined" ||
    typeof indexedDB === "undefined" ||
    navigator.webdriver
  )
    return;
  client = qc;
  qc.getQueryCache().subscribe((event) => {
    if (event.type === "updated" && event.query.queryKey[0] === "session")
      void checkPeriodicOverview();
  });
  subscribePreviewRole(() => {
    void checkPeriodicOverview();
  });
  window.addEventListener("focus", () => void checkPeriodicOverview());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void checkPeriodicOverview();
  });
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener(
      "controllerchange",
      () => void checkPeriodicOverview()
    );
    navigator.serviceWorker.addEventListener("message", (event) => {
      if (event.data?.type === "MEDIARR_OVERVIEW_UPDATED") void checkPeriodicOverview();
    });
  }
  void checkPeriodicOverview();
}
