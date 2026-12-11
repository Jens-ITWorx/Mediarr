import { orderRecords, type OrderRecord, type WorkerReply, type WorkerRequest } from "./worker-order.js";

/** MA047: holds one library's records and answers search/sort requests for them. */
interface WorkerScope {
  onmessage: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (value: WorkerReply) => void;
}
const scope = globalThis as unknown as WorkerScope;
let version = -1;
let records: OrderRecord[] = [];
const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

scope.onmessage = (event) => {
  const message = event.data;
  if (message.type === "load") {
    version = message.version;
    records = message.records;
    return;
  }
  // a request for records this worker does not hold is not answered; the page computes in place
  if (message.version !== version) return;
  scope.postMessage({
    requestId: message.requestId,
    version,
    order: orderRecords(records, message.needle, message.steps, collator),
  });
};
