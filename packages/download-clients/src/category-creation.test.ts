import { describe, expect, it } from "vitest";
import type { SafeHttpClient, SafeResponse } from "@mediarr/networking";
import { mintTestCapability } from "@mediarr/effects/testing";
import { DelugeAdapter, SabnzbdAdapter, type ClientConfig } from "./index.js";

/** Master TODO 86 — consent-gated category/label creation for Deluge and SABnzbd. */
function response(value: unknown, headers: SafeResponse["headers"] = {}): SafeResponse {
  const text = JSON.stringify(value);
  return {
    statusCode: 200,
    headers,
    body: Buffer.from(text),
    url: "http://client",
    text: () => text,
    json: () => value,
  };
}

const base = (kind: string, settings: Record<string, unknown>): ClientConfig => ({
  id: kind,
  name: kind,
  kind,
  host: kind,
  port: 1,
  useSsl: false,
  urlBase: null,
  username: null,
  password: "password",
  apiKey: "key",
  category: "Mediarr-Movies",
  settings,
});

const acquire = () => mintTestCapability("ACQUISITION", "test.categories");
const magnet = "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567";

function fakeDeluge(labels: string[]) {
  const calls: string[] = [];
  const http = {
    request: async (_url: string, init?: { body?: string }) => {
      const payload = JSON.parse(init?.body ?? "{}") as { method: string; params: unknown[] };
      calls.push(`${payload.method}(${JSON.stringify(payload.params)})`);
      if (payload.method === "auth.login")
        return response({ result: true }, { "set-cookie": "_session_id=abc; Path=/" });
      if (payload.method === "label.get_labels") return response({ result: labels, error: null });
      if (payload.method === "label.add") labels.push(String(payload.params[0]));
      return response({ result: null, error: null });
    },
  } as unknown as SafeHttpClient;
  return { http, calls };
}

describe("Deluge label creation", () => {
  it("creates the missing label (lower case) only with consent, then labels the torrent", async () => {
    const { http, calls } = fakeDeluge([]);
    await new DelugeAdapter(http).add(
      await acquire(),
      base("deluge", { createMissingCategories: true }),
      { url: magnet }
    );
    expect(calls).toContain('label.add(["mediarr-movies"])');
    expect(calls).toContain(
      'label.set_torrent(["0123456789abcdef0123456789abcdef01234567","mediarr-movies"])'
    );
  });

  it("never creates labels without consent and leaves existing ones alone", async () => {
    const without = fakeDeluge([]);
    await new DelugeAdapter(without.http).add(await acquire(), base("deluge", {}), { url: magnet });
    expect(without.calls.some((call) => call.startsWith("label.add"))).toBe(false);
    const existing = fakeDeluge(["mediarr-movies"]);
    await new DelugeAdapter(existing.http).add(
      await acquire(),
      base("deluge", { createMissingCategories: true }),
      {
        url: magnet,
      }
    );
    expect(existing.calls.some((call) => call.startsWith("label.add"))).toBe(false);
  });
});

function fakeSab(categories: string[]) {
  const calls: Record<string, string>[] = [];
  const http = {
    request: async (url: string) => {
      const params = Object.fromEntries(new URL(url).searchParams.entries());
      calls.push(params);
      if (params.mode === "get_config")
        return response({ config: { categories: categories.map((name) => ({ name })) } });
      if (params.mode === "set_config") categories.push(params.name!);
      if (params.mode === "addurl") return response({ status: true, nzo_ids: ["SABnzbd_nzo_1"] });
      return response({ status: true });
    },
  } as unknown as SafeHttpClient;
  return { http, calls };
}

describe("SABnzbd category creation", () => {
  it("creates a missing category with defaults before adding, only with consent", async () => {
    const { http, calls } = fakeSab(["*", "tv"]);
    const result = await new SabnzbdAdapter(http).add(
      await acquire(),
      base("sabnzbd", { createMissingCategories: true }),
      {
        url: "https://indexer.example/get.nzb",
      }
    );
    expect(result.externalId).toBe("SABnzbd_nzo_1");
    const created = calls.find((call) => call.mode === "set_config");
    expect(created).toMatchObject({
      section: "categories",
      keyword: "Mediarr-Movies",
      name: "Mediarr-Movies",
    });
    expect(calls.findIndex((call) => call.mode === "set_config")).toBeLessThan(
      calls.findIndex((call) => call.mode === "addurl")
    );
  });

  it("does not touch categories without consent or when the category exists", async () => {
    const without = fakeSab([]);
    await new SabnzbdAdapter(without.http).add(await acquire(), base("sabnzbd", {}), {
      url: "https://indexer.example/a.nzb",
    });
    expect(
      without.calls.some((call) => call.mode === "set_config" || call.mode === "get_config")
    ).toBe(false);
    const existing = fakeSab(["mediarr-movies"]);
    await new SabnzbdAdapter(existing.http).add(
      await acquire(),
      base("sabnzbd", { createMissingCategories: true }),
      {
        url: "https://indexer.example/a.nzb",
      }
    );
    expect(existing.calls.some((call) => call.mode === "set_config")).toBe(false);
  });
});
