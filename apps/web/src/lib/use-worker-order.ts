import { useEffect, useMemo, useRef, useState } from "react";
import { orderRecords, WORKER_THRESHOLD, type OrderRecord, type OrderStep, type WorkerReply, type WorkerRequest } from "./worker-order.js";

let versions = 0;

function createWorker(): Worker | null {
  try {
    if (typeof Worker === "undefined") return null;
    return new Worker(new URL("./worker-order.worker.ts", import.meta.url), { type: "module" });
  } catch {
    return null;
  }
}

/**
 * MA047: the order of the rows matching `needle`, computed in a worker for large libraries. While the
 * worker answers a new keystroke, the previous answer for the same rows stays on screen; when the rows
 * themselves change, the first order is computed in place once. Small libraries and browsers without
 * workers compute synchronously with the same function, so the result never differs.
 */
export function useWorkerOrder(records: readonly OrderRecord[], needle: string, steps: readonly OrderStep[]): number[] {
  const large = records.length >= WORKER_THRESHOLD;
  const stepsKey = JSON.stringify(steps);
  const worker = useRef<Worker | null>(null);
  const loaded = useRef<{ version: number; records: readonly OrderRecord[] } | null>(null);
  const latest = useRef(0);
  const [answer, setAnswer] = useState<{ records: readonly OrderRecord[]; order: number[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const useWorker = large && !failed;

  useEffect(() => {
    if (!useWorker) return;
    const instance = createWorker();
    if (!instance) {
      setFailed(true);
      return;
    }
    worker.current = instance;
    instance.onmessage = (event: MessageEvent<WorkerReply>) => {
      const current = loaded.current;
      if (current && event.data.requestId === latest.current && event.data.version === current.version)
        setAnswer({ records: current.records, order: event.data.order });
    };
    instance.onerror = () => setFailed(true);
    return () => {
      instance.terminate();
      worker.current = null;
      loaded.current = null;
    };
  }, [useWorker]);

  useEffect(() => {
    const instance = worker.current;
    if (!useWorker || !instance) return;
    if (loaded.current?.records !== records) {
      loaded.current = { version: ++versions, records };
      instance.postMessage({ type: "load", version: loaded.current.version, records: [...records] } satisfies WorkerRequest);
    }
    latest.current += 1;
    instance.postMessage({
      type: "order",
      version: loaded.current.version,
      requestId: latest.current,
      needle,
      steps: [...steps],
    } satisfies WorkerRequest);
  }, [useWorker, records, needle, stepsKey]);

  const answered = useWorker && answer !== null && answer.records === records;
  const inPlace = useMemo(
    () => (answered ? null : orderRecords(records, needle, steps)),
    [answered, records, needle, stepsKey]
  );
  return inPlace ?? answer!.order;
}
