import { setTimeout as nativeSetTimeout, clearTimeout as nativeClearTimeout } from "node:timers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { CircuitOpenError as HttpCircuitOpenError, SafeHttpClient } from "@mediarr/networking";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { IdentityRepository, MetadataRepository } from "@mediarr/domain";
import {
  MetadataOrchestrator,
  type MetadataProvider,
  type ProviderFieldValues,
} from "./orchestrator.js";
import { CircuitOpenError, makeResilient, ProviderHealthStore } from "./resilient.js";
import { ProviderCredentialStore } from "./credentials.js";
import { AniListProvider } from "./providers/anilist.js";
import { CredentialRejectedError, MetadataNoMatchError } from "./governance.js";

let ctx: TestDbContext;

beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

/** A controllable provider: scripts success/failure/timeout per call, counts calls. */
class ScriptedProvider implements MetadataProvider {
  readonly key = "scripted";
  readonly domains = ["movie"];
  calls = 0;
  script: ("ok" | "fail" | "hang")[] = [];
  okPayload: ProviderFieldValues = {
    fields: { title: "Dune", genres: ["Sci-Fi"] },
    aliases: [{ namespace: "movie", value: "603" }],
    confidence: 0.9,
  };

  async fetch(): Promise<ProviderFieldValues> {
    const action = this.script[this.calls] ?? "ok";
    this.calls++;
    if (action === "fail") throw new Error("provider 500");
    if (action === "hang") return new Promise(() => {}); // never resolves → timeout
    return this.okPayload;
  }
}

describe("makeResilient — caching", () => {
  it("reports a cached catalog miss as skipped and preserves existing metadata", async () => {
    const db = ctx.handle.db;
    const id = await new IdentityRepository(db).create("movie");
    const metadata = new MetadataRepository(db);
    await metadata.setField(id, "title", "Existing Title", { provider: "seed" });
    const inner = new ScriptedProvider();
    inner.fetch = async () => {
      inner.calls++;
      throw new MetadataNoMatchError(inner.key);
    };
    const orch = new MetadataOrchestrator(db);
    orch.register(makeResilient(inner, db, { retries: 2 }));
    const report = await orch.refresh(
      id,
      "movie",
      { title: "Unknown fixture" },
      { providerPriority: [inner.key] }
    );
    expect(report.providersFailed).toEqual([]);
    expect(report.providersSkipped).toEqual([
      { provider: inner.key, reason: "no matching catalog entry" },
    ]);
    expect((await metadata.getField(id, "title"))?.value).toBe("Existing Title");
    expect(inner.calls).toBe(1);
  });
  it("reports a refused key once, without retrying, and skips the provider in the refresh", async () => {
    const db = ctx.handle.db;
    const id = await new IdentityRepository(db).create("movie");
    const inner = new ScriptedProvider();
    inner.fetch = async () => {
      inner.calls++;
      throw new CredentialRejectedError(inner.key);
    };
    const orch = new MetadataOrchestrator(db);
    orch.register(makeResilient(inner, db, { retries: 2 }));
    const report = await orch.refresh(id, "movie", { title: "Dune" }, { providerPriority: [inner.key] });
    expect(report.providersFailed).toEqual([]);
    expect(report.providersSkipped).toEqual([{ provider: inner.key, reason: "credential rejected" }]);
    expect(inner.calls).toBe(1);
    const health = (await new ProviderHealthStore(db).list()).find((h) => h.provider === inner.key);
    expect(health?.lastError).toContain("rejected the configured credential");
  });
  it("pauses a refused key for hours, across restarts, until new credentials are saved", async () => {
    const db = ctx.handle.db;
    const inner = new ScriptedProvider();
    let refuse = true;
    inner.fetch = async () => {
      inner.calls++;
      if (refuse) throw new CredentialRejectedError(inner.key);
      return inner.okPayload;
    };
    // default threshold (5) and cooldown (60 s): a refusal opens the circuit at once, for hours
    const wrapped = makeResilient(inner, db, { retries: 0 });
    await expect(wrapped.fetch({ domain: "movie", title: "A" })).rejects.toBeInstanceOf(CredentialRejectedError);
    const openUntil = await new ProviderHealthStore(db).breakerOpenUntil(inner.key);
    expect(openUntil! - Date.now()).toBeGreaterThan(5 * 60 * 60 * 1000);
    // a new wrapper (a restart) still names the key, without calling the provider
    const afterRestart = makeResilient(inner, db, { retries: 0 });
    await expect(afterRestart.fetch({ domain: "movie", title: "B" })).rejects.toBeInstanceOf(CredentialRejectedError);
    expect(inner.calls).toBe(1);
    // saving new credentials closes the circuit: the next request goes out immediately
    refuse = false;
    await new ProviderCredentialStore(db, () => undefined).set(inner.key, { API_KEY: "new" });
    await expect(afterRestart.fetch({ domain: "movie", title: "C" })).resolves.toBeDefined();
    expect(inner.calls).toBe(2);
  });
  it("keeps naming the refused key while the circuit it opened is cooling down", async () => {
    const db = ctx.handle.db;
    const inner = new ScriptedProvider();
    let next: () => Error | null = () => new CredentialRejectedError(inner.key);
    inner.fetch = async () => {
      inner.calls++;
      const error = next();
      if (error) throw error;
      return inner.okPayload;
    };
    const wrapped = makeResilient(inner, db, { retries: 0, breakerThreshold: 1, breakerCooldownMs: 60_000 });
    const reopen = () =>
      db.updateTable("metadata_provider_health").set({ breaker_open_until: null }).where("provider", "=", inner.key).execute();
    await expect(wrapped.fetch({ domain: "movie", title: "A" })).rejects.toBeInstanceOf(CredentialRejectedError);
    // The breaker is open now: no second call, and still the real cause instead of an "outage".
    await expect(wrapped.fetch({ domain: "movie", title: "B" })).rejects.toBeInstanceOf(CredentialRejectedError);
    expect(inner.calls).toBe(1);
    // The HTTP client's own circuit, opened by the same refusals, is no new cause either.
    await reopen();
    next = () => new HttpCircuitOpenError("https://provider.invalid");
    await expect(wrapped.fetch({ domain: "movie", title: "C" })).rejects.toBeInstanceOf(CredentialRejectedError);
    // Once the provider fails for another reason, an open circuit means an outage again.
    await reopen();
    next = () => new Error("provider 500");
    await expect(wrapped.fetch({ domain: "movie", title: "D" })).rejects.toThrow("provider 500");
    await expect(wrapped.fetch({ domain: "movie", title: "E" })).rejects.toBeInstanceOf(CircuitOpenError);
    // A working key clears everything.
    await reopen();
    next = () => null;
    await expect(wrapped.fetch({ domain: "movie", title: "F" })).resolves.toMatchObject({ fields: { title: "Dune" } });
  });
  it("caches negative catalog matches without retrying or opening the provider breaker", async () => {
    const inner = new ScriptedProvider();
    inner.fetch = async () => {
      inner.calls++;
      throw new MetadataNoMatchError(inner.key);
    };
    const wrapped = makeResilient(inner, ctx.handle.db, {
      retries: 2,
      breakerThreshold: 1,
      cacheTtlMs: 60000,
    });
    const lookup = { domain: "movie", title: "Unknown fixture" };
    expect(await wrapped.fetch(lookup)).toEqual({ fields: {}, noMatch: true });
    expect(await wrapped.fetch(lookup)).toEqual({ fields: {}, noMatch: true });
    expect(inner.calls).toBe(1);
    const health = (await new ProviderHealthStore(ctx.handle.db).list())[0]!;
    expect(health.failCount).toBe(0);
    expect(health.breakerOpen).toBe(false);
  });
  it("caches a successful response and serves it without a second network call", async () => {
    const inner = new ScriptedProvider();
    const wrapped = makeResilient(inner, ctx.handle.db, { cacheTtlMs: 60_000 });
    const a = await wrapped.fetch({ domain: "movie", title: "Dune", year: 2021 });
    const b = await wrapped.fetch({ domain: "movie", title: "Dune", year: 2021 });
    expect(a.fields.title).toBe("Dune");
    expect(b.fields.title).toBe("Dune");
    expect(inner.calls).toBe(1); // second call served from cache
  });

  it("single-flights concurrent cache misses for the same lookup", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const inner = new ScriptedProvider();
    inner.fetch = async () => {
      inner.calls++;
      await gate;
      return inner.okPayload;
    };
    const wrapped = makeResilient(inner, ctx.handle.db, { retries: 0 });
    const lookup = { domain: "movie", title: "Dune" };
    const requests = Array.from({ length: 25 }, () => wrapped.fetch(lookup));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(inner.calls).toBe(1);
    release();
    await Promise.all(requests);
    expect(inner.calls).toBe(1);
  });

  it("records one provider failure for all subscribers of a failed single-flight", async () => {
    const inner = new ScriptedProvider();
    inner.script = ["fail"];
    const wrapped = makeResilient(inner, ctx.handle.db, { retries: 0 });
    const lookup = { domain: "movie", title: "Shared failure" };
    await Promise.allSettled(Array.from({ length: 25 }, () => wrapped.fetch(lookup)));
    const health = await new ProviderHealthStore(ctx.handle.db).list();
    expect(inner.calls).toBe(1);
    expect(health[0]?.failCount).toBe(1);
  });

  it("keeps the real provider error when the HTTP client's own circuit is open", async () => {
    const inner = new ScriptedProvider();
    let transportOpen = false;
    inner.fetch = async () => {
      inner.calls++;
      if (transportOpen) throw new HttpCircuitOpenError("https://api4.thetvdb.com");
      throw new Error("tvdb: InvalidAPIKey: apikey invalid");
    };
    const wrapped = makeResilient(inner, ctx.handle.db, { retries: 2 });
    await wrapped.fetch({ domain: "movie", title: "First" }).catch(() => undefined);
    transportOpen = true;
    const callsBefore = inner.calls;
    await expect(wrapped.fetch({ domain: "movie", title: "Second" })).rejects.toBeInstanceOf(HttpCircuitOpenError);
    // an open transport circuit is not retried and adds no new failure evidence
    expect(inner.calls).toBe(callsBefore + 1);
    const health = await new ProviderHealthStore(ctx.handle.db).list();
    expect(health[0]?.failCount).toBe(1);
    expect(health[0]?.lastError).toBe("tvdb: InvalidAPIKey: apikey invalid");
  });

  it("does not count caller cancellation as a provider failure", async () => {
    const inner = new ScriptedProvider();
    let release!: () => void;
    inner.fetch = async () => {
      inner.calls++;
      await new Promise<void>((resolve) => (release = resolve));
      return inner.okPayload;
    };
    const wrapped = makeResilient(inner, ctx.handle.db, { retries: 0 });
    const controller = new AbortController();
    const request = wrapped.fetch(
      { domain: "movie", title: "Cancelled" },
      { signal: controller.signal }
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort(new Error("caller cancelled"));
    await expect(request).rejects.toThrow("caller cancelled");
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const health = await new ProviderHealthStore(ctx.handle.db).list();
    expect(health[0]?.failCount ?? 0).toBe(0);
    expect(health[0]?.breakerOpen ?? false).toBe(false);
  });
});

describe("makeResilient — resilience (outage never corrupts identity)", () => {
  it("serves STALE cache when the provider later fails (stale-while-error)", async () => {
    const inner = new ScriptedProvider();
    const wrapped = makeResilient(inner, ctx.handle.db, {
      cacheTtlMs: 1,
      retries: 0,
      staleWhileError: true,
    });
    const first = await wrapped.fetch({ domain: "movie", title: "Dune", year: 2021 }); // caches
    expect(first.fields.title).toBe("Dune");
    await new Promise((r) => setTimeout(r, 5)); // cache now stale
    inner.script = ["fail"];
    const second = await wrapped.fetch({ domain: "movie", title: "Dune", year: 2021 });
    expect(second.fields.title).toBe("Dune"); // stale cache served → no throw, identity safe
  });

  it("a failing provider does NOT overwrite existing identity fields (orchestrator)", async () => {
    const db = ctx.handle.db;
    const identities = new IdentityRepository(db);
    const metadata = new MetadataRepository(db);
    const id = await identities.create("movie");
    await metadata.setField(id, "title", "Existing Title", { provider: "seed" });

    const inner = new ScriptedProvider();
    inner.script = ["fail"]; // provider is down, no cache yet
    const orch = new MetadataOrchestrator(db);
    orch.register(makeResilient(inner, db, { retries: 0, staleWhileError: true }));
    const report = await orch.refresh(
      id,
      "movie",
      { title: "Dune" },
      { providerPriority: ["scripted"] }
    );

    expect(report.providersFailed).toHaveLength(1);
    // the existing field is untouched — a provider outage never destroys identity metadata
    const field = await metadata.getField(id, "title");
    expect(field?.value).toBe("Existing Title");
  });
});

describe("makeResilient — retry + circuit breaker + health", () => {
  it("retries transient failures then succeeds; records health", async () => {
    const inner = new ScriptedProvider();
    inner.script = ["fail", "fail", "ok"];
    const wrapped = makeResilient(inner, ctx.handle.db, { retries: 2 });
    const res = await wrapped.fetch({ domain: "movie", title: "Dune" });
    expect(res.fields.title).toBe("Dune");
    expect(inner.calls).toBe(3);
    const health = await new ProviderHealthStore(ctx.handle.db).list();
    expect(health[0]!.provider).toBe("scripted");
    expect(health[0]!.okCount).toBe(1);
    expect(health[0]!.consecutiveFailures).toBe(0);
  });

  it("opens the circuit after the threshold and then fast-fails without calling the provider", async () => {
    const inner = new ScriptedProvider();
    const wrapped = makeResilient(inner, ctx.handle.db, {
      retries: 0,
      breakerThreshold: 3,
      breakerCooldownMs: 60_000,
      cacheTtlMs: 60_000,
    });
    inner.script = ["fail", "fail", "fail"];
    for (let i = 0; i < 3; i++)
      await wrapped.fetch({ domain: "movie", title: `M${i}` }).catch(() => undefined);
    const health = await new ProviderHealthStore(ctx.handle.db).list();
    expect(health[0]!.breakerOpen).toBe(true);

    // breaker open + no cache for this lookup → fast CircuitOpenError, provider NOT called
    const before = inner.calls;
    await expect(wrapped.fetch({ domain: "movie", title: "New" })).rejects.toBeInstanceOf(
      CircuitOpenError
    );
    expect(inner.calls).toBe(before);
  });

  it("times out a hanging provider", async () => {
    let aborted = false;
    const inner: MetadataProvider = {
      key: "scripted",
      domains: ["movie"],
      fetch: async (_lookup, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(options.signal?.reason);
          });
        }),
    };
    const wrapped = makeResilient(inner, ctx.handle.db, { retries: 0, timeoutMs: 50 });
    await expect(wrapped.fetch({ domain: "movie", title: "Dune" })).rejects.toThrow(/timeout/);
    expect(aborted).toBe(true);
  });

  it("aborts a real provider HTTP connection at the resilient deadline", async () => {
    const deadlineMs = 12_345;
    let fireDeadline: (() => void) | undefined;
    let connectionClosed = false;
    let acceptRequest!: () => void;
    let closeConnection!: () => void;
    const accepted = new Promise<void>((resolve) => {
      acceptRequest = resolve;
    });
    const closed = new Promise<void>((resolve) => {
      closeConnection = resolve;
    });
    const server = createServer((_req, res) => {
      res.once("close", () => {
        connectionClosed = true;
        closeConnection();
      });
      acceptRequest();
    });
    const bounded = async (event: Promise<unknown>, label: string) => {
      let timer: ReturnType<typeof nativeSetTimeout> | undefined;
      try {
        await Promise.race([
          event,
          new Promise<never>((_resolve, reject) => {
            timer = nativeSetTimeout(
              () => reject(new Error(`Timed out waiting for ${label}`)),
              5_000
            );
          }),
        ]);
      } finally {
        if (timer) nativeClearTimeout(timer);
      }
    };
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test server did not bind");
    const client = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], timeoutMs: 30_000 });
    // Intercept only this wrapper's deadline; HTTP I/O and all other timers stay real.
    // Fire the actual makeResilient callback after the server proves receipt of the request.
    const timerSpy = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation((callback, delay, ...args) => {
        if (delay === deadlineMs) {
          fireDeadline = () => callback(...args);
          return nativeSetTimeout(() => undefined, 60_000);
        }
        return nativeSetTimeout(callback, delay, ...args);
      });
    let settled: Promise<void> | undefined;
    try {
      const provider = new AniListProvider(client, `http://127.0.0.1:${address.port}`);
      const wrapped = makeResilient(provider, ctx.handle.db, { retries: 0, timeoutMs: deadlineMs });
      // Attach rejection handling immediately; do not leave an unhandled rejection while waiting.
      const outcome = wrapped.fetch({ domain: "anime", title: "x" }).then(
        () => ({ error: null }),
        (error: unknown) => ({ error })
      );
      settled = outcome.then(() => undefined);
      await bounded(accepted, "provider request acceptance");
      expect(connectionClosed).toBe(false);
      expect(fireDeadline).toBeTypeOf("function");
      fireDeadline!();
      await bounded(settled, "resilient timeout rejection");
      expect((await outcome).error).toBeInstanceOf(Error);
      expect(String((await outcome).error)).toContain(`timeout after ${deadlineMs}ms`);
      await bounded(closed, "server-side connection close");
      expect(connectionClosed).toBe(true);
    } finally {
      fireDeadline?.();
      timerSpy.mockRestore();
      server.closeAllConnections();
      await client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (settled) await bounded(settled, "provider cleanup");
    }
  });
});

describe("orchestrator — field merge strategies (M24)", () => {
  class ProviderA implements MetadataProvider {
    readonly key = "a";
    readonly domains = ["movie"];
    async fetch(): Promise<ProviderFieldValues> {
      return { fields: { title: "Title A", genres: ["Sci-Fi", "Action"] }, confidence: 0.6 };
    }
  }
  class ProviderB implements MetadataProvider {
    readonly key = "b";
    readonly domains = ["movie"];
    async fetch(): Promise<ProviderFieldValues> {
      return { fields: { title: "Title B", genres: ["Action", "Drama"] }, confidence: 0.9 };
    }
  }

  it("union merges array fields across providers (dedup, priority order)", async () => {
    const db = ctx.handle.db;
    const id = await new IdentityRepository(db).create("movie");
    const orch = new MetadataOrchestrator(db);
    orch.register(new ProviderA());
    orch.register(new ProviderB());
    await orch.refresh(
      id,
      "movie",
      {},
      { providerPriority: ["a", "b"], fieldMerge: { genres: "union" } }
    );
    const genres = await new MetadataRepository(db).getField<string[]>(id, "genres");
    expect(genres?.value).toEqual(["Sci-Fi", "Action", "Drama"]); // A's then B's new ones, deduped
  });

  it("highest-confidence picks the most-confident provider's value", async () => {
    const db = ctx.handle.db;
    const id = await new IdentityRepository(db).create("movie");
    const orch = new MetadataOrchestrator(db);
    orch.register(new ProviderA());
    orch.register(new ProviderB());
    await orch.refresh(
      id,
      "movie",
      {},
      { providerPriority: ["a", "b"], fieldMerge: { title: "highest-confidence" } }
    );
    const title = await new MetadataRepository(db).getField<string>(id, "title");
    expect(title?.value).toBe("Title B"); // B has confidence 0.9 > A's 0.6
  });

  it("priority (default) applies the top provider and records the rest as candidates", async () => {
    const db = ctx.handle.db;
    const id = await new IdentityRepository(db).create("movie");
    const orch = new MetadataOrchestrator(db);
    orch.register(new ProviderA());
    orch.register(new ProviderB());
    await orch.refresh(id, "movie", {}, { providerPriority: ["a", "b"] });
    const metadata = new MetadataRepository(db);
    expect((await metadata.getField<string>(id, "title"))?.value).toBe("Title A");
    const candidates = await metadata.getCandidates<string>(id, "title");
    expect(candidates.some((c) => c.value === "Title B")).toBe(true);
  });
});
