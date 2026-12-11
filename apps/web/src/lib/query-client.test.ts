import { describe, expect, it, vi } from "vitest";
import { ApiRequestError } from "./api.js";
import { QueryObserver } from "@tanstack/react-query";
import {
  createAppQueryClient,
  DEFAULT_QUERY_STALE_TIME_MS,
  retryTransient,
} from "./query-client.js";

const unauthenticated = () =>
  new ApiRequestError(
    { code: "UNAUTHENTICATED", message: "Authentication required", correlationId: "c" },
    401
  );

describe("browser secret cache policy", () => {
  it("does not retain inactive mutations and never retries secret-bearing requests", () => {
    const options = createAppQueryClient().getDefaultOptions().mutations;
    expect(options?.gcTime).toBe(0);
    expect(options?.retry).toBe(false);
  });
});

describe("query defaults (audit W3)", () => {
  it("keeps freshness rereads (mount, focus, reconnect) on by default; heavy lists opt into a window", () => {
    expect(createAppQueryClient().getDefaultOptions().queries?.staleTime).toBe(
      DEFAULT_QUERY_STALE_TIME_MS
    );
    expect(DEFAULT_QUERY_STALE_TIME_MS).toBe(0);
  });

  it("does not retry client errors but retries transient failures a bounded number of times", () => {
    expect(retryTransient(0, unauthenticated())).toBe(false);
    expect(
      retryTransient(
        0,
        new ApiRequestError({ code: "NOT_FOUND", message: "x", correlationId: "c" }, 404)
      )
    ).toBe(false);
    expect(retryTransient(0, new TypeError("network"))).toBe(true);
    expect(retryTransient(3, new TypeError("network"))).toBe(false);
  });
});

describe("global session loss (audit W9)", () => {
  it("signs the shell out and drops cached data when any query answers UNAUTHENTICATED", async () => {
    vi.useFakeTimers();
    try {
      const client = createAppQueryClient();
      client.setQueryData(["session"], { user: { username: "admin" } });
      client.setQueryData(["movies", "list", ""], { pages: [] });
      await client
        .fetchQuery({ queryKey: ["jobs-recent"], queryFn: () => Promise.reject(unauthenticated()) })
        .catch(() => undefined);
      expect(client.getQueryData(["session"])).toBeNull();
      vi.runAllTimers();
      expect(client.getQueryData(["movies", "list", ""])).toBeUndefined();
      expect(client.getQueryCache().find({ queryKey: ["session"] })).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("also reacts to a refused mutation, but ignores other 401 codes", async () => {
    const client = createAppQueryClient();
    client.setQueryData(["session"], { user: { username: "admin" } });
    await client
      .getMutationCache()
      .build(client, {
        mutationFn: () =>
          Promise.reject(
            new ApiRequestError(
              { code: "INVALID_CREDENTIALS", message: "wrong", correlationId: "c" },
              401
            )
          ),
      })
      .execute(undefined)
      .catch(() => undefined);
    expect(client.getQueryData(["session"])).not.toBeNull();

    await client
      .getMutationCache()
      .build(client, { mutationFn: () => Promise.reject(unauthenticated()) })
      .execute(undefined)
      .catch(() => undefined);
    expect(client.getQueryData(["session"])).toBeNull();
  });
});

it("invalidates an old role immediately and coalesces concurrent permission-refusal revalidation", async () => {
  const client = createAppQueryClient();
  client.setQueryData(["session"], { user: { id: "actor", role: "admin" }, features: { adult: true } });
  let resolveSession!: (data: unknown) => void;
  const readSession = vi.fn(() => new Promise((resolve) => { resolveSession = resolve; }));
  const observer = new QueryObserver(client, { queryKey: ["session"], queryFn: readSession, staleTime: Infinity, retry: false });
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    const forbidden = new ApiRequestError({ code: "FORBIDDEN", message: "No permission", correlationId: "fixture" }, 403);
    await Promise.all(["first-private-read", "second-private-read"].map((key) => client.fetchQuery({ queryKey: [key], queryFn: () => Promise.reject(forbidden) }).catch(() => undefined)));
    expect(client.getQueryState(["session"])?.status).not.toBe("success");
    expect(client.getQueryData(["session"])).toBeUndefined();
    expect(client.getQueryState(["session"])?.isInvalidated).toBe(true);
    expect(readSession).toHaveBeenCalledOnce();
    resolveSession({ user: { id: "actor", role: "user" }, features: { adult: false } });
    await vi.waitFor(() => expect(client.getQueryState(["session"])?.status).toBe("success"));
    expect(client.getQueryData(["session"])).toEqual({ user: { id: "actor", role: "user" }, features: { adult: false } });
  } finally { unsubscribe(); client.clear(); }
});

it("does not recursively revalidate when the session read itself is refused", async () => {
  const client = createAppQueryClient();
  client.setQueryData(["session"], { user: { id: "actor", role: "admin" } });
  const forbidden = new ApiRequestError({ code: "FORBIDDEN", message: "No permission", correlationId: "fixture" }, 403);
  const readSession = vi.fn(() => Promise.reject(forbidden));
  const observer = new QueryObserver(client, { queryKey: ["session"], queryFn: readSession, staleTime: Infinity, retry: false });
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    await client.fetchQuery({ queryKey: ["private-read"], queryFn: () => Promise.reject(forbidden) }).catch(() => undefined);
    await vi.waitFor(() => expect(client.getQueryState(["session"])?.fetchStatus).toBe("idle"));
    expect(readSession).toHaveBeenCalledOnce();
    expect(client.getQueryState(["session"])?.status).toBe("error");
  } finally { unsubscribe(); client.clear(); }
});
