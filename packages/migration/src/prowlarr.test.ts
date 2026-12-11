import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { prowlarrIdFromUrl, readProwlarrState, reconcileWithProwlarr } from "./prowlarr.js";

/**
 * P0F slice 2 — Prowlarr reconciliation is a read-only comparison. Fixture shapes mirror the live
 * Prowlarr 2.x API observed on 2026-09-03 (`/indexer`, `/indexerstatus`, `/appprofile`, `/tag`).
 */
const INDEXERS = [
  {
    id: 1,
    name: "1337x",
    enable: true,
    protocol: "torrent",
    privacy: "public",
    priority: 25,
    tags: [1],
    appProfileId: 1,
    implementation: "Cardigann",
    supportsRss: true,
    supportsSearch: true,
    capabilities: {
      categories: [
        { id: 5000, name: "TV" },
        { id: 2000, name: "Movies" },
      ],
    },
    fields: [{ name: "apiKey", value: "SHOULD-NEVER-LEAK" }],
  },
  {
    id: 8,
    name: "Private Tracker",
    enable: true,
    protocol: "torrent",
    privacy: "private",
    priority: 10,
    tags: [],
    appProfileId: 1,
    implementation: "Cardigann",
    supportsRss: true,
    supportsSearch: true,
    capabilities: { categories: [] },
  },
  {
    id: 12,
    name: "Usenet Thing",
    enable: true,
    protocol: "usenet",
    privacy: "private",
    priority: 25,
    tags: [],
    appProfileId: 1,
    implementation: "Newznab",
    supportsRss: true,
    supportsSearch: true,
    capabilities: { categories: [] },
  },
  {
    id: 20,
    name: "Dead Public",
    enable: false,
    protocol: "torrent",
    privacy: "public",
    priority: 25,
    tags: [],
    appProfileId: 1,
    implementation: "Cardigann",
    supportsRss: true,
    supportsSearch: true,
    capabilities: { categories: [] },
  },
  {
    id: 33,
    name: "By Name Only",
    enable: true,
    protocol: "torrent",
    privacy: "public",
    priority: 50,
    tags: [],
    appProfileId: 1,
    implementation: "Cardigann",
    supportsRss: true,
    supportsSearch: true,
    capabilities: { categories: [] },
  },
];
const STATUS = [
  {
    indexerId: 8,
    disabledTill: new Date(Date.now() + 3_600_000).toISOString(),
    mostRecentFailure: new Date(Date.now() - 600_000).toISOString(),
    initialFailure: "2025-12-14T21:37:08Z",
  },
];

let server: Server;
let baseUrl: string;
beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.headers["x-api-key"] !== "p") {
      res.statusCode = 401;
      return res.end();
    }
    res.setHeader("content-type", "application/json");
    switch (url.pathname) {
      case "/api/v1/system/status":
        return res.end(JSON.stringify({ version: "2.1.3.4523" }));
      case "/api/v1/indexer":
        return res.end(JSON.stringify(INDEXERS));
      case "/api/v1/indexerstatus":
        return res.end(JSON.stringify(STATUS));
      case "/api/v1/appprofile":
        return res.end(JSON.stringify([{ id: 1, name: "Standard" }]));
      case "/api/v1/tag":
        return res.end(JSON.stringify([{ id: 1, label: "movies" }]));
      default:
        res.statusCode = 404;
        return res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const http = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], timeoutMs: 5_000 });

describe("Prowlarr reconciliation", () => {
  it("reads indexers with status, profile and tag names and never carries field secrets", async () => {
    const state = await readProwlarrState(http, { url: baseUrl, apiKey: "p" });
    expect(state.source).toEqual({ app: "prowlarr", version: "2.1.3.4523", location: baseUrl });
    expect(state.indexers).toHaveLength(5);
    expect(state.indexers[0]).toMatchObject({
      id: 1,
      name: "1337x",
      enable: true,
      protocol: "torrent",
      privacy: "public",
      priority: 25,
      tags: ["movies"],
      appProfile: "Standard",
      categories: [5000, 2000],
      status: null,
    });
    expect(state.indexers[1]!.status?.disabledTill).toBe(STATUS[0]!.disabledTill);
    expect(JSON.stringify(state)).not.toContain("SHOULD-NEVER-LEAK");
    expect(prowlarrIdFromUrl(`${baseUrl}/12/api`, baseUrl)).toBe(12);
    expect(prowlarrIdFromUrl("https://other.example/12/api", baseUrl)).toBeNull();
    expect(prowlarrIdFromUrl(`${baseUrl}/other/12/api`, baseUrl)).toBeNull();
    expect(prowlarrIdFromUrl(`${baseUrl}/prowlarr/12/api`, `${baseUrl}/prowlarr/`)).toBe(12);
  });

  it("matches by Prowlarr endpoint id, then by name, and explains what is missing or extra", async () => {
    const state = await readProwlarrState(http, { url: baseUrl, apiKey: "p" });
    const report = reconcileWithProwlarr(
      [
        {
          id: "m1",
          name: "1337x (Prowlarr)",
          protocol: "torznab",
          url: `${baseUrl}/1/api`,
          enabled: true,
          priority: 25,
          state: "untested",
        },
        {
          id: "m8",
          name: "Private Tracker (Prowlarr)",
          protocol: "torznab",
          url: `${baseUrl}/8/api`,
          enabled: false,
          priority: 25,
          state: "disabled",
        },
        {
          id: "m33",
          name: "By Name Only",
          protocol: "torznab",
          url: "https://direct.example/api",
          enabled: true,
          priority: 50,
        },
        {
          id: "m99",
          name: "Gone (Prowlarr)",
          protocol: "torznab",
          url: `${baseUrl}/99/api`,
          enabled: true,
          priority: 25,
        },
        {
          id: "mdirect",
          name: "Direct Torznab",
          protocol: "torznab",
          url: "https://direct2.example/api",
          enabled: true,
          priority: 25,
        },
      ],
      state
    );
    expect(report.counts).toEqual({
      prowlarr: 5,
      prowlarrEnabled: 4,
      prowlarrDisabledTemporarily: 1,
      mediarr: 5,
      matched: 3,
      withDifferences: 1,
      missingInMediarr: 2,
      extraInMediarr: 2,
    });
    const priv = report.matched.find((m) => m.prowlarrId === 8)!;
    expect(report.dependencies).toEqual({ enabledProxy: 2, disabledProxy: 1, enabledOther: 2, enabledMissing: 2 });
    expect(priv.route).toBe("proxy");
    expect(report.matched.find((m) => m.prowlarrId === 33)!.route).toBe("unverified");
    expect(priv.diffs).toEqual([
      { field: "enabled", mediarr: false, prowlarr: true },
      { field: "priority", mediarr: 25, prowlarr: 10 },
    ]);
    expect(priv.prowlarr.status?.disabledTill).toBeTruthy();
    expect(report.matched.find((m) => m.prowlarrId === 33)!.diffs).toEqual([]);
    expect(report.missingInMediarr.map((m) => [m.name, m.reason])).toEqual([
      ["Usenet Thing", expect.stringContaining("usenet")],
      ["Dead Public", expect.stringContaining("disabled in Prowlarr")],
    ]);
    expect(report.extraInMediarr.map((m) => [m.name, m.reason])).toEqual([
      ["Gone (Prowlarr)", "points at Prowlarr indexer #99, which no longer exists there"],
      ["Direct Torznab", "not a Prowlarr endpoint (direct indexer)"],
    ]);
    const wrongProtocol = reconcileWithProwlarr(
      [{ id: "m1", name: "1337x", protocol: "newznab", url: `${baseUrl}/1/api`, enabled: true, priority: 25 }],
      { ...state, indexers: [state.indexers[0]!] }
    );
    expect(wrongProtocol.dependencies.enabledMissing).toBe(1);
  });
});
