import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useQueryClient, type Query } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import {
  browserOnline,
  liveStreamReturned,
  waitStage,
  type WaitStage,
} from "../lib/connection.js";
import { liveConnection } from "../lib/live-updates.js";
import { shownSnapshotAt } from "../lib/query-persist.js";
import { formatClockTime } from "../lib/format.js";
import { Button } from "./ui/index.js";
import { Tooltip } from "./ui/Tooltip.js";
import { UiIcon } from "./UiIcon.js";

const RECONNECTED_NOTICE_MS = 4_000;

function subscribeOnline(listener: () => void): () => void {
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
}

/** `navigator.onLine` as React state. */
export function useBrowserOnline(): boolean {
  return useSyncExternalStore(subscribeOnline, browserOnline, () => true);
}

/**
 * How long the oldest request still in flight has been waiting (MA015, VI088). Polling reads come
 * and go, so the age is per request, not "something has been loading since".
 */
/** MA114: the snapshot time while the page still shows data restored from the last visit. */
function useShownSnapshotAt(): number | null {
  const client = useQueryClient();
  const [at, setAt] = useState<number | null>(() => shownSnapshotAt(client));
  useEffect(() => {
    // the cache also reports while another component renders, so the answer waits for the next tick
    let pending: number | null = null;
    const update = () => {
      pending ??= window.setTimeout(() => {
        pending = null;
        setAt(shownSnapshotAt(client));
      }, 0);
    };
    update();
    const unsubscribe = client.getQueryCache().subscribe(update);
    return () => {
      unsubscribe();
      if (pending !== null) window.clearTimeout(pending);
    };
  }, [client]);
  return at;
}

function useOldestWait(): WaitStage {
  const client = useQueryClient();
  const starts = useRef(new Map<Query, number>());
  const [stage, setStage] = useState<WaitStage>("normal");
  useEffect(() => {
    const cache = client.getQueryCache();
    const track = (query: Query) => {
      if (query.state.fetchStatus === "fetching") {
        if (!starts.current.has(query)) starts.current.set(query, Date.now());
      } else starts.current.delete(query);
    };
    for (const query of cache.getAll()) track(query);
    const unsubscribe = cache.subscribe((event) => {
      if (event.type === "removed") starts.current.delete(event.query);
      else track(event.query);
    });
    const timer = window.setInterval(() => {
      let oldest = Number.POSITIVE_INFINITY;
      for (const start of starts.current.values()) oldest = Math.min(oldest, start);
      setStage(Number.isFinite(oldest) ? waitStage(Date.now() - oldest) : "normal");
    }, 1_000);
    return () => {
      unsubscribe();
      window.clearInterval(timer);
    };
  }, [client]);
  return stage;
}

/**
 * The connection slot of the status strip: what the page cannot say itself (MA013–MA017, VI088):
 * an offline device, a dropped live-update stream, the moment the connection returns, and a server
 * that answers slowly. After a reconnect TanStack Query rereads the active queries once by itself
 * (`refetchOnReconnect`), so this only reports it.
 */
export function ConnectionNotice() {
  const client = useQueryClient();
  const online = useBrowserOnline();
  // SN001's registry: "interrupted" once no open live stream is connected any more.
  const liveState = useSyncExternalStore(liveConnection.subscribe, liveConnection.getSnapshot, () => "idle" as const);
  const liveBroken = liveState === "interrupted";
  const previousLive = useRef(liveState);
  const wait = useOldestWait();
  const snapshotAt = useShownSnapshotAt();
  const [reconnected, setReconnected] = useState(false);
  const wasOnline = useRef(online);
  useEffect(() => {
    if (online && !wasOnline.current) {
      setReconnected(true);
      const timer = window.setTimeout(() => setReconnected(false), RECONNECTED_NOTICE_MS);
      wasOnline.current = online;
      return () => window.clearTimeout(timer);
    }
    wasOnline.current = online;
    if (!online) setReconnected(false);
    return undefined;
  }, [online]);

  // SN125: the server came back after the live stream dropped: say so once and reread what is shown.
  useEffect(() => {
    const returned = liveStreamReturned(previousLive.current, liveState);
    previousLive.current = liveState;
    if (!returned) return undefined;
    setReconnected(true);
    void client.refetchQueries({ type: "active" });
    const timer = window.setTimeout(() => setReconnected(false), RECONNECTED_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [liveState, client]);

  let content: { icon: string; text: string; tone: string; actions?: boolean; reconnect?: boolean } | null = null;
  if (!online) content = { icon: "cloud_off", text: t("mav.connection.offline"), tone: "text-warning" };
  else if (reconnected) content = { icon: "cloud_done", text: t("mav.connection.back"), tone: "text-success" };
  else if (wait === "stalled")
    content = { icon: "hourglass_bottom", text: t("mav.connection.stalled"), tone: "text-warning", actions: true };
  else if (wait === "slow") content = { icon: "hourglass_top", text: t("mav.connection.slow"), tone: "text-ink-2" };
  else if (liveBroken)
    content = { icon: "sync_problem", text: t("mav.connection.liveBroken"), tone: "text-ink-2", reconnect: true };
  else if (snapshotAt !== null)
    content = { icon: "history", text: t("mav.connection.snapshot", { time: formatClockTime(snapshotAt) }), tone: "text-ink-3" };

  return (
    <div aria-live="polite" className="min-w-0 empty:hidden">
      {content && (
        <div className={`flex min-w-0 items-center gap-x-2 ${content.tone}`}>
          <UiIcon name={content.icon} className="text-ui" />
          <Tooltip content={content.text}>
            <span className="truncate">{content.text}</span>
          </Tooltip>
          {content.actions && (
            <span className="inline-flex shrink-0">
              <Button
                variant="ghost"
                className="shrink-0 px-2 md:min-h-7 md:py-0.5"
                onClick={() => void client.cancelQueries({ fetchStatus: "fetching" })}
              >
                {t("mav.connection.stop")}
              </Button>
              <Button
                variant="ghost"
                className="shrink-0 px-2 md:min-h-7 md:py-0.5"
                onClick={() => void client.refetchQueries({ type: "active" }, { cancelRefetch: true })}
              >
                {t("mav.connection.again")}
              </Button>
            </span>
          )}
          {content.reconnect && (
            // SN001: skip the remaining backoff instead of waiting up to 30 s.
            <Button variant="ghost" className="shrink-0 px-2 md:min-h-7 md:py-0.5" onClick={() => liveConnection.reconnect()}>
              {t("mav.connection.reconnect")}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
