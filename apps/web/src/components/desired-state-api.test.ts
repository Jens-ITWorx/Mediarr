import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  parsePolicyDefinitions,
  previewPolicySource,
  syncPolicySource,
} from "./desired-state-api.js";
import { setApiMutationScope } from "../lib/mutation-intents.js";

const fetchMock = vi.fn<typeof fetch>();
const storage = new Map<string, string>();
const sessionStorageFixture = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => { storage.set(key, value); },
  removeItem: (key: string) => { storage.delete(key); },
};

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(
    async () =>
      new Response(
        JSON.stringify({
          sourceId: "source/id",
          sourceName: "TRaSH",
          fromRevision: null,
          toRevision: "r2",
          contentHash: "a".repeat(64),
          entries: [],
          summary: {
            add: 0,
            update: 0,
            adopt: 0,
            "skip-override": 0,
            "skip-ignored": 0,
            deprecate: 0,
            unchanged: 0,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
  );
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("sessionStorage", sessionStorageFixture);
  setApiMutationScope('["fixture","admin",false]');
});

afterEach(() => { setApiMutationScope(null); storage.clear(); vi.unstubAllGlobals(); });

describe("desired-state web API", () => {
  it("makes the saved pin authoritative and fingerprints the exact preview request", () => {
    const parsed = parsePolicyDefinitions(
      JSON.stringify({ revision: "embedded", formats: [{ name: "x265", spec: {} }] }),
      "pinned"
    );
    expect(parsed.body).toEqual({
      revision: "pinned",
      formats: [{ name: "x265", spec: {} }],
    });
    expect(parsed.fingerprint).toBe(JSON.stringify(parsed.body));

    const changed = parsePolicyDefinitions(
      JSON.stringify({ revision: "embedded", formats: [{ name: "x265", spec: { score: 1 } }] }),
      "pinned"
    );
    expect(changed.fingerprint).not.toBe(parsed.fingerprint);
  });

  it("rejects ambiguous or malformed source documents before preview", () => {
    expect(() => parsePolicyDefinitions("not-json", null)).toThrow(/valid JSON/i);
    expect(() => parsePolicyDefinitions("[]", null)).toThrow(/JSON object/i);
    expect(() => parsePolicyDefinitions(JSON.stringify({ revision: "r1" }), null)).toThrow(
      /exactly one/i
    );
    expect(() =>
      parsePolicyDefinitions(JSON.stringify({ formats: [], trashFormats: [] }), null)
    ).toThrow(/exactly one/i);
    expect(() => parsePolicyDefinitions(JSON.stringify({ formats: {} }), null)).toThrow(
      /formats must be an array/i
    );
  });

  it("uses parameterized preview and sync routes with the same definition body", async () => {
    const definitions = { revision: "r2", formats: [{ name: "x265", spec: {} }] };
    await previewPolicySource("source/id", definitions);
    await syncPolicySource("source/id", definitions);

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/v1/policy/sources/source%2Fid/preview",
      expect.objectContaining({ method: "POST", body: JSON.stringify(definitions) })
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/v1/policy/sources/source%2Fid/sync",
      expect.objectContaining({ method: "POST", body: JSON.stringify(definitions) })
    );
  });
});
