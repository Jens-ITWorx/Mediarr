import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HttpRequester, SafeResponse } from "@mediarr/networking";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { DefinitionStore, RemoteDefinitionSource, syncDefinitionSources } from "./index.js";

/** Master TODO 202/177 — operator-chosen remote definition sources, imported with provenance. */
const definition = (id: string, path = "/api/search") => `
id: ${id}
name: ${id}
language: en-US
type: public
links:
  - https://tracker.example/
caps:
  categorymappings:
    - {id: movies, cat: Movies, desc: Movies}
  modes:
    search: [q]
search:
  paths:
    - path: ${path}
      response:
        type: json
  inputs:
    q: "{{ .Keywords }}"
  rows:
    selector: data
  fields:
    title:
      selector: name
    download:
      selector: link
`;

function fakeHttp(files: Record<string, string>): HttpRequester {
  return {
    request: async (url) => {
      const body = files[String(url)];
      const buffer = Buffer.from(body ?? "missing");
      return {
        statusCode: body === undefined ? 404 : 200,
        headers: {},
        body: buffer,
        url: String(url),
        text: () => buffer.toString("utf8"),
        json: () => JSON.parse(buffer.toString("utf8")),
      } satisfies SafeResponse;
    },
  };
}

let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

describe("remote definition sources", () => {
  it("imports a JSON index, reports unchanged/updated on refresh and keeps going past failures", async () => {
    const store = new DefinitionStore(ctx.handle.db);
    const files: Record<string, string> = {
      "https://defs.example/index.json": JSON.stringify(["a.yml", "b.yml", "gone.yml", "bad.yml"]),
      "https://defs.example/a.yml": definition("alpha"),
      "https://defs.example/b.yml": definition("beta"),
      "https://defs.example/bad.yml": "id: [unterminated",
    };
    const http = fakeHttp(files);
    const source = new RemoteDefinitionSource(http, "https://defs.example/index.json");
    const first = await syncDefinitionSources(store, [source]);
    expect(first.created.sort()).toEqual(expect.arrayContaining(["alpha", "beta"]));
    expect(first.failed).toEqual([{ url: "https://defs.example/gone.yml", error: "HTTP 404" }]);
    expect(first.invalid).toHaveLength(1);
    const alpha = (await store.list()).find((row) => row.id === "alpha")!;
    expect(alpha.source_url).toBe("https://defs.example/a.yml");
    expect(alpha.sha256).toMatch(/^[0-9a-f]{64}$/);

    files["https://defs.example/b.yml"] = definition("beta", "/api/v2/search");
    const second = await syncDefinitionSources(store, [source]);
    expect(second.unchanged).toContain("alpha");
    expect(second.updated).toEqual(["beta"]);
  });

  it("imports a single YAML URL and refuses non-http sources", async () => {
    const store = new DefinitionStore(ctx.handle.db);
    const http = fakeHttp({ "https://defs.example/one.yaml": definition("one") });
    const report = await syncDefinitionSources(store, [
      new RemoteDefinitionSource(http, "https://defs.example/one.yaml"),
      new RemoteDefinitionSource(http, "https://defs.example/missing.yaml"),
    ]);
    expect(report.created).toEqual(["one"]);
    expect(report.failed).toEqual([
      { url: "https://defs.example/missing.yaml", error: "HTTP 404" },
    ]);
    expect(() => new RemoteDefinitionSource(http, "file:///etc/passwd")).toThrow(/http/);
  });

  it("keeps an index on its own origin and never lets one source replace another's definition", async () => {
    const store = new DefinitionStore(ctx.handle.db);
    const http = fakeHttp({
      "https://defs.example/index.json": JSON.stringify(["http://192.168.1.1/admin", "one.yaml"]),
      "https://defs.example/one.yaml": definition("one"),
      "https://other.example/one.yaml": definition("one", "/api/other"),
    });
    const first = await syncDefinitionSources(store, [
      new RemoteDefinitionSource(http, "https://defs.example/index.json"),
    ]);
    expect(first.failed).toEqual([
      { url: "http://192.168.1.1/admin", error: "outside the index's origin" },
    ]);
    expect(first.created).toEqual(["one"]);
    const second = await syncDefinitionSources(store, [
      new RemoteDefinitionSource(http, "https://other.example/one.yaml"),
    ]);
    expect(second.updated).toEqual([]);
    expect(second.failed[0]?.error).toMatch(/was imported from https:\/\/defs\.example\/one\.yaml/);
  });
});
