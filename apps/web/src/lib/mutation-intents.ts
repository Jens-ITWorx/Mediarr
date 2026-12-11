import { t } from "../i18n/messages.js";
import { sha256Hex as digest } from "./browser-hash.js";
import { createRequestId } from "./request-id.js";

/** Only opaque keys and digests persist; request bodies and responses never enter browser storage. */
interface Intent {
  scope: string;
  digest: string;
  key: string;
}
const STORAGE = "mediarr.mutation-intents.v1";
const LIMIT = 128;
let scope: string | null | undefined;
const running = new Map<string, Promise<unknown>>();

function read(): Intent[] {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(STORAGE) ?? "[]");
    if (
      !Array.isArray(value) ||
      value.length > LIMIT ||
      value.some(
        (item) =>
          !item ||
          typeof item !== "object" ||
          typeof item.scope !== "string" ||
          !/^[a-f0-9]{64}$/.test(item.scope) ||
          !/^[a-f0-9]{64}$/.test(item.digest) ||
          typeof item.key !== "string" ||
          !/^[a-zA-Z0-9_-]{16,100}$/.test(item.key)
      )
    )
      throw new Error();
    return value as Intent[];
  } catch {
    throw new Error(t("mutationIntent.storageUnavailable"));
  }
}
function write(value: Intent[]): void {
  try {
    sessionStorage.setItem(STORAGE, JSON.stringify(value));
  } catch {
    throw new Error(t("mutationIntent.storageUnavailable"));
  }
}

/** Called synchronously by the authenticated shell; pending identity reads never authorize a write. */
export function setApiMutationScope(next: string | null | undefined): void {
  if (next === scope) return;
  if (next === null || (scope && next !== undefined && next !== scope)) {
    running.clear();
    settled.clear();
    try {
      sessionStorage.removeItem(STORAGE);
    } catch {
      /* The next write fails before issuing. */
    }
  }
  scope = next;
}

export function mutationScope(): string | null | undefined {
  return scope;
}

let preparing = 0;
const settled = new Set<string>();
function releaseSettled() {
  if (preparing) return;
  for (const identity of settled) running.delete(identity);
  settled.clear();
}

export async function withMutationIntent<T>(
  path: string,
  init: RequestInit,
  request: (headers: Headers) => Promise<{ value: T; release: boolean }>
): Promise<T> {
  const method = (init.method ?? "GET").toUpperCase();
  const security = /^\/(?:auth|account)(?:\/|$)/.test(path);
  const started = scope;
  // Authentication may start before a session exists; already-bound security actions still
  // belong to their initiating account, including one-time MFA responses.
  const scopeBound = !security || Boolean(started);
  if (!security && !started) throw new Error(t("mutationIntent.scopeRequired"));
  let identity: string;
  let promise: Promise<T>;
  preparing++;
  try {
    const headers = new Headers(init.headers),
      explicit = headers.get("idempotency-key");
    const scopeDigest = await digest(started ?? "pre-session-security");
    const intentDigest = await digest(JSON.stringify([method, path, init.body ?? null, explicit]));
    identity = `${scopeDigest}:${intentDigest}`;
    if (scopeBound && scope !== started) throw new Error(t("mutationIntent.scopeChanged"));
    const existing = running.get(identity);
    if (existing) promise = existing as Promise<T>;
    else {
      const execute = async (): Promise<T> => {
        const records = read();
        let intent = records.find(
          (item) => item.scope === scopeDigest && item.digest === intentDigest
        );
        if (!intent) {
          if (records.length >= LIMIT) throw new Error(t("mutationIntent.capacity"));
          intent = {
            scope: scopeDigest,
            digest: intentDigest,
            key: explicit ?? createRequestId(),
          };
          write([...records, intent]);
        }
        headers.set("idempotency-key", intent.key);
        const result = await request(headers);
        if (scopeBound && scope !== started) throw new Error(t("mutationIntent.scopeChanged"));
        if (result.release)
          write(
            read().filter((item) => !(item.scope === scopeDigest && item.digest === intentDigest))
          );
        return result.value;
      };
      promise = execute();
      running.set(identity, promise);
    }
  } finally {
    preparing--;
    releaseSettled();
  }
  try {
    return await promise;
  } finally {
    if (running.get(identity) === promise) {
      settled.add(identity);
      releaseSettled();
    }
  }
}

/** Known pre-handler refusals have no admitted effect and can safely get a new intent later. */
export function releaseRefusedMutation(path: string, init: RequestInit): Promise<void> {
  return Promise.all([
    digest(scope ?? "pre-session-security"),
    digest(
      JSON.stringify([
        (init.method ?? "GET").toUpperCase(),
        path,
        init.body ?? null,
        new Headers(init.headers).get("idempotency-key"),
      ])
    ),
  ]).then(([current, fingerprint]) => {
    write(read().filter((item) => item.scope !== current || item.digest !== fingerprint));
  });
}
