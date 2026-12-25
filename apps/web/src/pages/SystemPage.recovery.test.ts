import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type * as ReactQuery from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setApiMutationScope } from "../lib/mutation-intents.js";
import { BackupsSection } from "./SystemPage.js";

type CreateBackup = {
  mutationFn: () => Promise<{ name: string }>;
  onSuccess: () => Promise<unknown>;
  onSettled: () => Promise<unknown>;
};
const mutations = vi.hoisted(() => ({ states: [] as Record<string, unknown>[], index: 0, calls: [] as CreateBackup[] }));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...(await importOriginal<typeof ReactQuery>()),
  useMutation: (options: CreateBackup) => {
    mutations.calls[mutations.index] = options;
    return {
      isPending: false,
      isSuccess: false,
      isError: false,
      mutate: vi.fn(),
      ...mutations.states[mutations.index++],
    };
  },
}));

function client(driver?: string) {
  const result = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity } },
  });
  result.setQueryData(["session"], { user: { id: "fixture-actor", username: "fixture", role: "admin" }, features: { adult: false } });
  result.setQueryData(["operations-observe"], { observe: false });
  if (driver)
    result.setQueryData(["backups", "fixture-actor", false, "admin"], {
      driver,
      backups: [
        {
          name: "backup-test",
          createdAt: "2026-09-09T00:00:00Z",
          sizeBytes: 1024,
          schemaVersion: "66",
        },
      ],
    });
  return result;
}
function render(qc: QueryClient) {
  mutations.index = 0;
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client: qc }, createElement(BackupsSection))
  );
}

beforeEach(() => {
  mutations.states = [];
  mutations.calls = [];
  const storage = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  setApiMutationScope("fixture-actor:admin:public");
});
afterEach(() => {
  setApiMutationScope(null);
  vi.unstubAllGlobals();
});

describe("backup recovery controls", () => {
  it.each([
    [true, "/api/v1/migration/takeover/backup"],
    [false, "/api/v1/system/backups"],
  ] as const)("creates one backup in the current mode (observe=%s) and refreshes the evidence", async (observe, endpoint) => {
    const qc = client("sqlite");
    qc.setQueryData(["operations-observe"], { observe });
    const keys = [["backups", "fixture-actor", false, "admin"], ["system", "updates"], ["migration-takeover"], ["cutover-checklist", "fixture-actor"]];
    for (const key of keys.slice(1)) qc.setQueryData(key, {});
    expect(render(qc)).toMatch(/<button(?![^>]* disabled="")[^>]*>Back up now<\/button>/);
    const create = mutations.calls[0]!;
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ name: "backup-new" }));
    try {
      await expect(create.mutationFn()).resolves.toMatchObject({ name: "backup-new" });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith(endpoint, expect.objectContaining({ method: "POST" }));
      await create.onSuccess();
      await create.onSettled();
      for (const key of keys) expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
    } finally { fetch.mockRestore(); }
  });
  it("refuses a stale mode even when the button was rendered before invalidation", async () => {
    const qc = client("sqlite");
    render(qc);
    const create = mutations.calls[0]!;
    await qc.invalidateQueries({ queryKey: ["operations-observe"] });
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected request"));
    try {
      await expect(create.mutationFn()).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();
      expect(render(qc)).toMatch(/<button[^>]* disabled=""[^>]*>Back up now<\/button>/);
    } finally { fetch.mockRestore(); }
  });
  it("reports an invalid snapshot response without falling back to another POST", async () => {
    const qc = client("postgres");
    qc.setQueryData(["operations-observe"], { observe: true });
    render(qc);
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ name: "" }));
    try {
      await expect(mutations.calls[0]!.mutationFn()).rejects.toThrow("Backup inventory or restore evidence is incomplete.");
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally { fetch.mockRestore(); }
  });
  it("does not submit after an admin role change", async () => {
    const qc = client("sqlite");
    qc.setQueryData(["operations-observe"], { observe: true });
    render(qc);
    qc.setQueryData(["session"], { user: { id: "fixture-actor", role: "user" }, features: { adult: false } });
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected request"));
    try {
      await expect(mutations.calls[0]!.mutationFn()).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();
    } finally { fetch.mockRestore(); }
  });
  it.each(["operator", "user"])("does not reveal admin inventory to %s", role => {
    const qc = client("sqlite");
    qc.setQueryData(["session"], { user: { id: "fixture-actor", role }, features: { adult: false } });
    expect(render(qc)).toBe("");
  });
  it("does not reuse global or another actor's cached inventory", () => {
    const qc = client("sqlite");
    qc.setQueryData(["backups"], qc.getQueryData(["backups", "fixture-actor", false, "admin"]));
    qc.setQueryData(["session"], { user: { id: "other-actor", role: "admin" }, features: { adult: false } });
    const html = render(qc);
    expect(html).not.toContain("backup-test");
    expect(html).toContain("Loading backups");
  });
  it("shows persisted restore proof and count evidence on its exact backup row after reopening", () => {
    const qc = client("sqlite");
    qc.setQueryDefaults(["backups", "fixture-actor", false, "admin"], { staleTime: Infinity });
    qc.setQueryData(["backups", "fixture-actor", false, "admin"], (data: Record<string, unknown> | undefined) => ({ ...data, restorability: {
      lastAttempt: { backupName: "backup-test", ok: true, at: "2026-11-07T12:00:00Z", counts: { users: 1, movies: 2, series: 3, file_assets: 4, jobs: 5 } },
      lastRestorable: { backupName: "backup-test", ok: true, at: "2026-11-07T12:00:00Z", counts: { users: 1, movies: 2, series: 3, file_assets: 4, jobs: 5 } }, newestBackup: "backup-test", newestBackupProven: true,
    } }));
    const html = render(qc);
    expect(html).toContain(">Restorable<");
    expect(html).toContain("Restored database: 1 users · 2 films · 3 series · 4 file records · 5 jobs");
    expect(html).toContain("Restore tested at");
  });
  it("loads current backups after retention prunes the most recently drilled backup", async () => {
    const qc = client("sqlite");
    const queryKey = ["backups", "fixture-actor", false, "admin"];
    render(qc);
    const queryFn = qc.getQueryCache().find({ queryKey })?.options.queryFn;
    expect(typeof queryFn).toBe("function");
    if (typeof queryFn !== "function") throw new Error("Backup query was not mounted");
    const inventory = {
      ...qc.getQueryData<Record<string, unknown>>(queryKey),
      restorability: {
        lastAttempt: {
          backupName: "backup-pruned", ok: true, at: "2026-09-08T12:00:00Z",
          counts: { users: 1, movies: 2, series: 3, file_assets: 4, jobs: 5 },
        },
        lastRestorable: null,
        newestBackup: "backup-test",
        newestBackupProven: false,
      },
    };
    const fetch = vi.spyOn(globalThis, "fetch");
    try {
      fetch.mockResolvedValueOnce(Response.json(inventory));
      await expect(queryFn({ client: qc, queryKey, signal: new AbortController().signal, meta: undefined }))
        .resolves.toEqual(inventory);
      qc.setQueryData(queryKey, inventory);
      const html = render(qc);
      expect(html).toContain("Back up now");
      expect(html).not.toContain(">Restorable<");
      expect(html).not.toContain("backup-pruned");

      fetch.mockResolvedValueOnce(Response.json({ ...inventory, restorability: {
        ...inventory.restorability, lastRestorable: inventory.restorability.lastAttempt,
      } }));
      await expect(queryFn({ client: qc, queryKey, signal: new AbortController().signal, meta: undefined }))
        .rejects.toThrow("Backup inventory or restore evidence is incomplete.");
    } finally {
      fetch.mockRestore();
    }
  });
  it("lets a newer persisted failure supersede old in-page success without exposing old table counts", () => {
    const qc = client("sqlite");
    qc.setQueryDefaults(["backups", "fixture-actor", false, "admin"], { staleTime: Infinity });
    qc.setQueryData(["backups", "fixture-actor", false, "admin"], (data: Record<string, unknown> | undefined) => ({ ...data, restorability: {
      lastAttempt: { backupName: "backup-test", ok: false, at: "2026-11-07T12:00:00Z", counts: {} },
      lastRestorable: null, newestBackup: "backup-test", newestBackupProven: false,
    } }));
    mutations.states = [{}, {}, { variables: "backup-test", submittedAt: 1, isSuccess: true, data: { ok: true, counts: {} } }];
    const html = render(qc);
    expect(html).toContain(">Drill failed<");
    expect(html).not.toContain(">Restorable<");
    expect(html).not.toContain("Restored:");
  });
  it.each([1, 2])(
    "shows the newest pending/failed check instead of an older success (mutation %s)",
    (latest) => {
      const earlier = latest === 1 ? 2 : 1;
      mutations.states = [{}, {}, {}];
      mutations.states[earlier] = {
        isSuccess: true,
        submittedAt: 1,
        variables: "backup-test",
        data: { ok: true, detail: "old drill", counts: {}, checks: [] },
      };
      mutations.states[latest] = { isPending: true, submittedAt: 2, variables: "backup-test" };
      expect(render(client("sqlite"))).toContain("Checking…");
      mutations.states[latest] = {
        isError: true,
        submittedAt: 2,
        variables: "backup-test",
        error: new Error("latest request failed"),
      };
      const html = render(client("sqlite"));
      expect(html).toContain("Check failed");
      expect(html).not.toContain(">Verified<");
      expect(html).not.toContain(">Restorable<");
    }
  );
  it.each(["sqlite", "postgres"])(
    "offers creation and disposable restore testing for %s",
    (driver) => {
      const html = render(client(driver));
      expect(html).toContain("Back up now");
      expect(html).toContain("Test disposable restore");
      expect(html).toContain("It does not restore or replace this system.");
    }
  );

  it("does not present an unknown inventory as empty or enable creation", () => {
    const html = render(client());
    expect(html).toContain("Loading backups");
    expect(html).not.toContain("Back up now");
    expect(html).not.toContain("Pruning old backups");
  });

  it("exposes inventory failure and retry", async () => {
    const qc = client();
    await expect(
      qc.fetchQuery({
        queryKey: ["backups", "fixture-actor", false, "admin"],
        queryFn: async () => {
          throw new Error("inventory offline");
        },
      })
    ).rejects.toThrow("inventory offline");
    const html = render(qc);
    expect(html).toContain("inventory offline");
    expect(html).toContain("Retry backups");
    expect(html).not.toContain("Back up now");
  });

  it("reports each operation failure instead of leaving silent buttons", () => {
    mutations.states = [
      "snapshot unavailable",
      "checksum request failed",
      "disposable database failed",
      "prune failed",
    ].map((message) => ({ isError: true, error: new Error(message), variables: "backup-test" }));
    const html = render(client("postgres"));
    expect(html.match(/role="alert"/g)).toHaveLength(4);
    for (const message of [
      "snapshot unavailable",
      "checksum request failed",
      "disposable database failed",
      "prune failed",
    ])
      expect(html).toContain(message);
  });

  it("shows failed verification checks and a negative restore result with their backup name", () => {
    mutations.states = [
      {},
      {
        isSuccess: true,
        variables: "backup-test",
        data: { ok: false, checks: [{ name: "checksum", ok: false, detail: "archive changed" }] },
      },
      {
        isSuccess: true,
        variables: "backup-test",
        data: { ok: false, detail: "restore rejected", counts: {} },
      },
    ];
    const html = render(client("sqlite"));
    expect(html).toContain("Backup verification failed");
    expect(html).toContain("archive changed");
    expect(html).toContain("Disposable restore test failed");
    expect(html).toContain("restore rejected");
  });

  it("disables concurrent recovery actions while a restore drill runs", () => {
    mutations.states = [{}, {}, { isPending: true, variables: "backup-test" }];
    const html = render(client("postgres"));
    expect(html).toContain("Testing restore…");
    // the four recovery actions and the ST107 backup download all wait for the running drill
    expect(html.match(/disabled=""/g)).toHaveLength(5);
  });
});
