import { createHash, webcrypto } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setApiMutationScope, withMutationIntent } from "./mutation-intents.js";
import { dismissObserveIntentOffer, observeIntentOffers, offerRefusedObserveIntent } from "./observe-intents.js";

const deferred = () => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};
const storage = new Map<string, string>();
beforeEach(() => {
  storage.clear();
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  setApiMutationScope(null);
  setApiMutationScope("actor-a:admin:public");
});
afterEach(() => {
  setApiMutationScope(null);
  vi.unstubAllGlobals();
});

describe.each(["native", "http"] as const)("browser mutation intents (%s)", (cryptoMode) => {
  beforeEach(() => {
    if (cryptoMode === "http")
      vi.stubGlobal("crypto", { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) });
  });
  it("shares one simultaneous request and starts a new intent after an acknowledged success", async () => {
    const held = deferred(),
      entered = deferred(),
      keys: string[] = [];
    const request = async (headers: Headers) => {
      keys.push(headers.get("idempotency-key")!);
      entered.release();
      await held.promise;
      return { value: { id: "one" }, release: true };
    };
    const first = withMutationIntent(
      "/movies",
      { method: "POST", body: '{"title":"One"}' },
      request
    );
    await entered.promise;
    const second = withMutationIntent(
      "/movies",
      { method: "POST", body: '{"title":"One"}' },
      request
    );
    held.release();
    expect(await first).toEqual({ id: "one" });
    expect(await second).toEqual({ id: "one" });
    expect(keys).toHaveLength(1);
    await withMutationIntent("/movies", { method: "POST", body: '{"title":"One"}' }, request);
    expect(keys).toHaveLength(2);
    expect(keys[1]).not.toBe(keys[0]);
  });
  it("retains the identical opaque key after a lost response without storing the payload", async () => {
    let issued: string | null = null;
    await expect(
      withMutationIntent(
        "/download-clients",
        { method: "POST", body: '{"password":"synthetic-sensitive-value"}' },
        async (headers) => {
          issued = headers.get("idempotency-key");
          throw new TypeError("Synthetic lost response");
        }
      )
    ).rejects.toThrow("Synthetic lost response");
    const persisted = [...storage.values()].join("");
    expect(persisted).not.toContain("synthetic-sensitive-value");
    expect(persisted).not.toContain("download-clients");
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    expect(JSON.parse(persisted)).toEqual([{
      scope: hash("actor-a:admin:public"),
      digest: hash(JSON.stringify(["POST", "/download-clients", '{"password":"synthetic-sensitive-value"}', null])),
      key: issued,
    }]);
    await withMutationIntent(
      "/download-clients",
      { method: "POST", body: '{"password":"synthetic-sensitive-value"}' },
      async (headers) => {
        expect(headers.get("idempotency-key")).toBe(issued);
        return { value: { id: "committed" }, release: true };
      }
    );
    expect([...storage.values()].join("")).toBe("[]");
  });
  it.each(["/movies", "/auth/mfa/enroll"])("refuses to issue if authority changes while the key is being prepared (%s)", async (path) => {
    let issued = false;
    const attempt = withMutationIntent(path, { method: "POST", body: "{}" }, async () => {
      issued = true;
      return { value: null, release: true };
    });
    setApiMutationScope("actor-b:admin:public");
    await expect(attempt).rejects.toThrow();
    expect(issued).toBe(false);
  });
  it.each(["/movies", "/auth/mfa/enroll"])("does not deliver a previous account's issued result after a context change (%s)", async (path) => {
    const entered = deferred(),
      held = deferred();
    const attempt = withMutationIntent(path, { method: "POST", body: "{}" }, async () => {
      entered.release();
      await held.promise;
      return { value: { privateResult: "previous-account" }, release: true };
    });
    await entered.promise;
    setApiMutationScope("actor-b:admin:public");
    held.release();
    await expect(attempt).rejects.toThrow();
  });
  it("allows pre-session login while retaining its opaque request identity", async () => {
    setApiMutationScope(null);
    await expect(withMutationIntent("/auth/login", {method:"POST",body:"{}"}, async headers => {
      expect(headers.get("idempotency-key")).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
      return {value:{ok:true},release:true};
    })).resolves.toEqual({ok:true});
  });
  it("fails before fetch when durable key storage is unavailable", async () => {
    vi.stubGlobal("sessionStorage", {
      getItem: () => {
        throw new Error("Synthetic storage denied");
      },
    });
    let issued = false;
    await expect(
      withMutationIntent("/movies", { method: "POST", body: "{}" }, async () => {
        issued = true;
        return { value: null, release: true };
      })
    ).rejects.toThrow();
    expect(issued).toBe(false);
  });
  it("does not replace an explicitly supplied operation key", async () => {
    const key = "fixture-key-000000";
    await withMutationIntent(
      "/movies",
      { method: "POST", headers: new Headers({ "idempotency-key": key }), body: "{}" },
      async (headers) => {
        expect(headers.get("idempotency-key")).toBe(key);
        return { value: null, release: true };
      }
    );
  });
  it("keeps an Observe refusal offer usable without secure-context UUID APIs", () => {
    const action = { kind: "movie-monitor", id: "fd1190de-d4f1-405d-a174-21f46365c449", monitored: true };
    const init = { method: "PATCH", body: JSON.stringify({ monitored: true }) };
    const path = `/movies/${action.id}`;
    try {
      offerRefusedObserveIntent(path, init);
      offerRefusedObserveIntent(path, init);
      const offers = observeIntentOffers();
      expect(offers).toHaveLength(1);
      expect(offers[0]).toMatchObject({ scope: "actor-a:admin:public", action });
      expect(offers[0]?.id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    } finally {
      for (const offer of observeIntentOffers()) dismissObserveIntentOffer(offer.id);
    }
  });
});
