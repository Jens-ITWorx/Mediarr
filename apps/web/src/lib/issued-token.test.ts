import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { setApiMutationScope } from "./mutation-intents.js";
import {
  consumeOneTimeResponse,
  consumeSensitiveRequest,
  issueTokenOnce,
  type IssuedTokenResponse,
} from "./issued-token.js";

const fetchMock = vi.fn<typeof fetch>();
const storage = new Map<string, string>();
const sessionStorageFixture = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => { storage.set(key, value); },
  removeItem: (key: string) => { storage.delete(key); },
};

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(
    new Response(
      JSON.stringify({
        id: "token-id",
        token: "one-time-secret",
        scopes: ["metrics"],
        expiresAt: "2030-01-01T00:00:00.000Z",
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    )
  );
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("sessionStorage", sessionStorageFixture);
  setApiMutationScope('["fixture","admin",false]');
});

afterEach(() => { setApiMutationScope(null); storage.clear(); vi.unstubAllGlobals(); });

describe("one-time token issuance", () => {
  it("clears a secret request slot before the network promise settles", async () => {
    const canary = "provider-key-that-must-not-remain-in-mutation-state";
    const slot: { current: { secrets: Record<string, string> } | null } = {
      current: { secrets: { apiKey: canary } },
    };
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const request = vi.fn(async (payload: { secrets: Record<string, string> }) => {
      expect(payload.secrets.apiKey).toBe(canary);
      expect(slot.current).toBeNull();
      await pending;
      return { configured: true };
    });

    const result = consumeSensitiveRequest(slot, request);
    expect(slot.current).toBeNull();
    release();
    await expect(result).resolves.toEqual({ configured: true });
    expect(slot.current).toBeNull();
  });

  it("clears the slot even when request construction throws", async () => {
    const slot: { current: { apiKey: string } | null } = { current: { apiKey: "canary" } };
    const result = consumeSensitiveRequest(slot, () => {
      throw new Error("request construction failed");
    });

    expect(slot.current).toBeNull();
    await expect(result).rejects.toThrow("request construction failed");
  });

  it("keeps a provider credential out of completed TanStack mutation state", async () => {
    const canary = "provider-key-not-for-the-mutation-cache";
    const slot: { current: { apiKey: string } | null } = { current: { apiKey: canary } };
    const client = new QueryClient({ defaultOptions: { mutations: { gcTime: Infinity } } });
    const mutation = new MutationObserver(client, {
      mutationFn: () =>
        consumeSensitiveRequest(slot, async (payload) => {
          expect(payload.apiKey).toBe(canary);
          return { configured: true };
        }),
    });

    await mutation.mutate();

    const retainedState = client.getMutationCache().getAll()[0]?.state;
    expect(slot.current).toBeNull();
    expect(retainedState?.variables).toBeUndefined();
    expect(JSON.stringify(retainedState)).not.toContain(canary);
  });

  it("consumes any one-time response without returning a cacheable value", async () => {
    const reveal = vi.fn<(value: { recoveryCodes: string[] }) => void>();

    const mutationResult = await consumeOneTimeResponse(
      async () => ({ recoveryCodes: ["recovery-secret"] }),
      reveal
    );

    expect(mutationResult).toBeUndefined();
    expect(reveal).toHaveBeenCalledWith({ recoveryCodes: ["recovery-secret"] });
  });

  it("reveals the raw value to component state but resolves with no cacheable data", async () => {
    const reveal = vi.fn<(issued: IssuedTokenResponse) => void>();

    const mutationResult = await issueTokenOnce(
      { name: "metrics-reader", scopes: ["metrics"] },
      reveal
    );

    expect(mutationResult).toBeUndefined();
    expect(reveal).toHaveBeenCalledWith({
      id: "token-id",
      token: "one-time-secret",
      scopes: ["metrics"],
      expiresAt: "2030-01-01T00:00:00.000Z",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/tokens",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ name: "metrics-reader", scopes: ["metrics"] }),
      })
    );
  });
});
