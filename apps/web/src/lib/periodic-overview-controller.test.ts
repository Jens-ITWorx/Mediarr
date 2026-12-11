import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { overviewDay, overviewWeekEnd, PERIODIC_CONFIG_KEY } from "./periodic-overview-core.js";
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.doUnmock("./api.js");
  vi.doUnmock("./periodic-overview-store.js");
  vi.doUnmock("./query-persist.js");
  vi.doUnmock("./view-as-role.js");
});
async function setup(liveActor = "actor-1") {
  vi.resetModules();
  const day = overviewDay(),
    scope = { userId: "actor-1", role: "admin", adult: false },
    nonce = "11111111-1111-4111-8111-111111111111";
  const session = {
    user: { id: "actor-1", username: "private", role: "admin" },
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
    mfaRequired: false,
    mfaVerifiedAt: null,
    mfaEnrollmentRequired: false,
    stepUpExpiresAt: null,
    mfaPolicy: "optional",
  };
  const snapshot = {
    version: 1,
    scope,
    nonce,
    savedAt: Date.now(),
    day,
    weekly: {
      range: { start: day, end: overviewWeekEnd(day) },
      bookAnnouncementsIncomplete: false,
      entries: [],
      counts: {
        total: 0,
        byDomain: { movie: 0, episode: 0, comic: 0, podcast: 0, audiobook: 0, book: 0 },
        byStatus: { downloaded: 0, missing: 0, unaired: 0, unmonitored: 0 },
      },
    },
    downloads: { downloads: [], total: 0, nextCursor: null },
  };
  const clear = vi.fn(async () => true),
    api = vi.fn(async () => ({ ...session, user: { ...session.user, id: liveActor } }));
  vi.doMock("./api.js", () => ({ api }));
  vi.doMock("./periodic-overview-store.js", () => ({
    clearPeriodicOverviewStorage: clear,
    putOverviewRecord: vi.fn(),
    readOverviewRecord: async (key: string) =>
      key === PERIODIC_CONFIG_KEY ? { version: 1, enabled: true, scope, nonce } : snapshot,
  }));
  vi.doMock("./query-persist.js", () => ({ noteOverviewRestored: vi.fn() }));
  vi.doMock("./view-as-role.js", () => ({
    previewRole: () => null,
    subscribePreviewRole: () => () => undefined,
  }));
  const unregister = vi.fn(async () => undefined),
    reg = {
      periodicSync: {
        getTags: async () => ["mediarr-public-overviews-v1"],
        register: vi.fn(),
        unregister,
      },
      active: {
        postMessage: (_data: unknown, ports: MessagePort[]) =>
          ports[0]!.postMessage({ protocol: 1 }),
      },
    };
  vi.stubGlobal("window", {
    isSecureContext: true,
    matchMedia: () => ({ matches: true }),
    addEventListener: vi.fn(),
  });
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener: vi.fn() });
  vi.stubGlobal("navigator", {
    webdriver: false,
    serviceWorker: { getRegistration: async () => reg, addEventListener: vi.fn() },
    permissions: { query: async () => ({ state: "granted" }) },
  });
  vi.stubGlobal("indexedDB", {});
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(["session"], session);
  const controller = await import("./periodic-overview.js");
  controller.startPeriodicOverview(qc);
  await controller.checkPeriodicOverview();
  return { qc, clear, api, unregister, controller };
}
describe("foreground background-receipt session witness", () => {
  it("checks the live cookie before injecting the three stale public overviews", async () => {
    const { qc, api, clear } = await setup();
    expect(api).toHaveBeenCalledWith("/auth/session", { cache: "no-store" });
    expect(clear).not.toHaveBeenCalled();
    expect(qc.getQueryData(["home", "this-week", overviewDay()])).toMatchObject({ entries: [] });
    expect(qc.getQueryState(["home", "this-week", overviewDay()])?.dataUpdatedAt).toBe(0);
    expect(qc.getQueryState(["home", "this-week", overviewDay()])?.isInvalidated).toBe(true);
    qc.clear();
  });
  it("refuses a cross-tab actor switch even while the tab's cached session still matches", async () => {
    const { qc, clear, unregister } = await setup("actor-2");
    expect(clear).toHaveBeenCalled();
    expect(unregister).toHaveBeenCalled();
    expect(qc.getQueryData(["home", "this-week", overviewDay()])).toBeUndefined();
    expect(qc.getQueryState(["session"])?.isInvalidated).toBe(true);
    qc.clear();
  });
});
