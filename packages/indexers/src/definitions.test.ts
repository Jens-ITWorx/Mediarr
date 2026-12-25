import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { SafeHttpClient } from "@mediarr/networking";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  applyFilters,
  DefinitionClient,
  DefinitionStore,
  parseSize,
  validateDefinition,
} from "./index.js";

const httpClient = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 });

const JSON_DEFINITION = (base: string): string => `
id: mock-json
name: Mock JSON Tracker
language: en-US
type: private
links:
  - ${base}
caps:
  categorymappings:
    - {id: movies_hd, cat: Movies/HD, desc: HD Movies}
  modes:
    search: [q]
    movie-search: [q, imdbid]
settings:
  - name: apikey
    type: password
    label: API Key
search:
  paths:
    - path: /api/search
      response:
        type: json
  inputs:
    q: "{{ .Keywords }}"
    imdb: "{{ .Query.Imdbid }}"
    token: "{{ .Config.apikey }}"
  rows:
    selector: data.results
  fields:
    title:
      selector: name
    download:
      selector: download_path
    size:
      selector: size_human
    seeders:
      selector: stats.seeders
    leechers:
      selector: stats.leechers
    category:
      text: Movies/HD
    infohash:
      selector: hash
      filters:
        - name: tolower
`;

const HTML_DEFINITION = (base: string): string => `
id: mock-html
name: Mock HTML Tracker
language: en-US
type: public
links:
  - ${base}
caps:
  categorymappings:
    - {id: 1, cat: 2000}
  modes:
    search: [q]
search:
  paths:
    - path: /browse
      response:
        type: html
  inputs:
    search: "{{ .Keywords }}"
  rows:
    selector: table.torrents tr.row
  fields:
    title:
      selector: td.name a
    download:
      selector: td.dl a
      attribute: href
    size:
      selector: td.size
    seeders:
      selector: td.seed
      filters:
        - name: replace
          args: [",", ""]
`;

describe("definition schema validation", () => {
  it("accepts a supported definition and rejects unsupported templates loudly", () => {
    const good = validateDefinition(parseYaml(JSON_DEFINITION("https://example.com")));
    expect(good.valid).toBe(true);

    const badTemplate = JSON_DEFINITION("https://example.com").replace(
      "{{ .Keywords }}",
      "{{ .Keywords | urlquery }}"
    );
    const bad = validateDefinition(parseYaml(badTemplate));
    expect(bad.valid).toBe(false);
    expect(bad.status).toBe("unsupported");
    expect(bad.errors.join(" ")).toContain("unsupported template construct");
    expect(bad.unsupported.join(" ")).toContain('pipeline "|"');
  });

  it("rejects unknown category names by name", () => {
    const badCat = JSON_DEFINITION("https://example.com").replace(
      "cat: Movies/HD",
      "cat: Movies/MadeUp"
    );
    const result = validateDefinition(parseYaml(badCat));
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toContain("Movies/MadeUp");
  });

  it("rejects structurally invalid definitions with paths", () => {
    const result = validateDefinition({ id: "X BAD ID", name: "x" });
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.startsWith("id"))).toBe(true);
  });

  it("rejects an unknown login method and accepts multiple search paths", () => {
    const definition = validateDefinition(parseYaml(JSON_DEFINITION("https://example.com"))).definition!;
    const login = validateDefinition({ ...definition, login: { method: "telepathy", path: "/login" } });
    const paths = validateDefinition({
      ...definition, search: { ...definition.search, paths: [...definition.search.paths, { path: "/alternate" }] },
    });
    expect(login.errors.join(" ")).toContain("login.method");
    expect(login.valid).toBe(false);
    expect(login.status).toBe("invalid");
    expect(paths.valid).toBe(true);
  });
});

describe("definition runtime", () => {
  let server: http.Server;
  let base: string;
  let lastRequest: { url: URL; body: string } | null = null;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        const url = new URL(req.url ?? "/", "http://x");
        lastRequest = { url, body };
        if (url.pathname === "/api/xml") {
          res.writeHead(200, { "content-type": "application/xml" }).end(
            "<data><results><name>007</name><size_human>1,5 GiB</size_human>" +
            "<stats><seeders>1,200</seeders><leechers>-2</leechers></stats></results></data>"
          );
        } else if (url.pathname === "/api/dates") {
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              data: {
                results: [
                  { name: "valid", published_at: "Wed, 02 Oct 2002 13:00:00 GMT" },
                  { name: "valid-offset", published_at: "Thu, 20 Aug 2026 10:00:00 +02:00" },
                  { name: "valid-offset-free", published_at: "2026-08-20T10:00:00" },
                  { name: "missing" },
                  { name: "malformed", published_at: "not-a-date" },
                  { name: "impossible-iso", published_at: "2026-02-30T10:00:00Z" },
                  { name: "impossible-iso-24-hour", published_at: "2026-02-28T24:00:00Z" },
                  { name: "impossible-time", published_at: "2026-08-20T25:00:00Z" },
                  { name: "impossible-rfc", published_at: "Mon, 30 Feb 2026 10:00:00 +0000" },
                  { name: "impossible-timezone", published_at: "Thu, 20 Aug 2026 10:00:00 +2460" },
                  { name: "date-prefix-junk", published_at: "2026-08-20garbage" },
                  { name: "impossible-month-first", published_at: "February 30, 2026" },
                  { name: "impossible-year-first-name", published_at: "2026 Feb 30" },
                  { name: "impossible-year-first-numeric", published_at: "2026/02/30" },
                  { name: "impossible-space-year-first", published_at: "2026 02 30" },
                  { name: "impossible-dashed-day-first", published_at: "30-Feb-2026" },
                  { name: "impossible-dashed-month-first", published_at: "02-30-2026" },
                ],
              },
            })
          );
        } else if (url.pathname === "/api/search") {
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              data: {
                results: [
                  {
                    name: "Dune.Part.Two.2024.2160p.WEB-DL-FLUX",
                    download_path: "/dl/dune2.torrent",
                    size_human: "24.5 GB",
                    stats: { seeders: 120, leechers: 14 },
                    hash: "ABCDEF0011223344556677889900AABBCCDDEEFF",
                  },
                ],
              },
            })
          );
        } else if (url.pathname === "/browse") {
          res.writeHead(200, { "content-type": "text/html" }).end(`
            <html><body><table class="torrents">
              <tr class="header"><td>ignored</td></tr>
              <tr class="row">
                <td class="name"><a href="/details/1">Ubuntu.24.04.ISO</a></td>
                <td class="dl"><a href="/download/1.torrent">get</a></td>
                <td class="size">5.2 GiB</td>
                <td class="seed">1,204</td>
              </tr>
              <tr class="row">
                <td class="name"><a href="/details/2">Debian.13.ISO</a></td>
                <td class="dl"><a href="/download/2.torrent">get</a></td>
                <td class="size">3.9 GiB</td>
                <td class="seed">640</td>
              </tr>
            </table></body></html>`);
        } else if (url.pathname === "/login") {
          if (body.includes("username=alice") && body.includes("password=s3cret")) {
            res.writeHead(200, { "set-cookie": "session=logged-in; Path=/" }).end("ok");
          } else {
            res.writeHead(200).end("bad credentials");
          }
        } else if (url.pathname === "/private/search") {
          if (req.headers.cookie?.includes("session=logged-in")) {
            res.writeHead(200, { "content-type": "application/json" }).end(
              JSON.stringify({
                data: {
                  results: [
                    {
                      name: "Private.Release",
                      download_path: "/dl/p.torrent",
                      size_human: "1 GB",
                      stats: { seeders: 5, leechers: 0 },
                      hash: "aa",
                    },
                  ],
                },
              })
            );
          } else {
            res.writeHead(403).end("no cookie");
          }
        } else {
          res.writeHead(404).end();
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("preserves numeric XML titles, localized sizes and only valid peer counts", async () => {
    const yaml = JSON_DEFINITION(base).replace("/api/search", "/api/xml").replace("type: json", "type: xml");
    const definition = validateDefinition(parseYaml(yaml)).definition!;
    const client = new DefinitionClient(httpClient, definition, {
      indexerId: "xml", indexerName: "Mock XML", baseUrl: base, settings: { apikey: "fixture" },
    });
    expect(await client.search({ mode: "search", q: "007" })).toMatchObject([
      { title: "007", sizeBytes: 1.5 * 1024 ** 3, seeders: 1200, leechers: null },
    ]);
  });

  it("executes a JSON definition: templates, nested selectors, filters, size parsing", async () => {
    const validation = validateDefinition(parseYaml(JSON_DEFINITION(base)));
    const client = new DefinitionClient(httpClient, validation.definition!, {
      indexerId: "d1",
      indexerName: "Mock JSON",
      baseUrl: base,
      settings: { apikey: "sekrit" },
    });

    const caps = await client.fetchCapabilities();
    expect(caps.movieSearch.params).toContain("imdbid");
    expect(caps.categories).toContain(2040);

    const results = await client.search({
      mode: "movie",
      q: "dune part two",
      imdbid: "tt15239678",
    });
    expect(lastRequest!.url.searchParams.get("q")).toBe("dune part two");
    expect(lastRequest!.url.searchParams.get("imdb")).toBe("tt15239678");
    expect(lastRequest!.url.searchParams.get("token")).toBe("sekrit");

    expect(results).toHaveLength(1);
    const r = results[0]!;
    expect(r.title).toBe("Dune.Part.Two.2024.2160p.WEB-DL-FLUX");
    expect(r.protocol).toBe("torrent");
    expect(r.downloadUrl).toBe(`${base}/dl/dune2.torrent`);
    const declared = validateDefinition(parseYaml(JSON_DEFINITION(base).replace("type: private", "type: private\nprotocol: usenet")));
    expect(declared.valid).toBe(true);
    const declaredResults = await new DefinitionClient(httpClient, declared.definition!, {
      indexerId: "d2", indexerName: "Declared", baseUrl: base, settings: { apikey: "sekrit" },
    }).search({ mode: "movie", q: "dune part two" });
    expect(declaredResults[0]?.protocol).toBe("usenet");
    expect(r.sizeBytes).toBe(Math.round(24.5 * 1024 ** 3));
    expect(r.seeders).toBe(120);
    expect(r.leechers).toBe(14);
    expect(r.infohash).toBe("abcdef0011223344556677889900aabbccddeeff");
    expect(r.categories).toEqual([2040]);
  });

  it("normalizes definition dates and keeps malformed or impossible values unknown", async () => {
    const yaml = JSON_DEFINITION(base)
      .replace("/api/search", "/api/dates")
      .replace("    infohash:", "    date:\n      selector: published_at\n    infohash:");
    const validation = validateDefinition(parseYaml(yaml));
    expect(validation.valid).toBe(true);
    const client = new DefinitionClient(httpClient, validation.definition!, {
      indexerId: "date-def",
      indexerName: "Date Definition",
      baseUrl: base,
      settings: { apikey: "sekrit" },
    });

    const results = await client.search({ mode: "search", q: "dates" });
    expect(results.map(({ title, publishDate }) => [title, publishDate])).toEqual([
      ["valid", "2002-10-02T13:00:00.000Z"],
      ["valid-offset", "2026-08-20T08:00:00.000Z"],
      ["valid-offset-free", "2026-08-20T10:00:00.000Z"],
      ["missing", null],
      ["malformed", null],
      ["impossible-iso", null],
      ["impossible-iso-24-hour", null],
      ["impossible-time", null],
      ["impossible-rfc", null],
      ["impossible-timezone", null],
      ["date-prefix-junk", null],
      ["impossible-month-first", null],
      ["impossible-year-first-name", null],
      ["impossible-year-first-numeric", null],
      ["impossible-space-year-first", null],
      ["impossible-dashed-day-first", null],
      ["impossible-dashed-month-first", null],
    ]);

    const filteredYaml = yaml.replace(
      "      selector: published_at",
      "      selector: published_at\n      filters:\n        - name: dateparse"
    );
    const filteredValidation = validateDefinition(parseYaml(filteredYaml));
    expect(filteredValidation.valid).toBe(true);
    const filteredClient = new DefinitionClient(httpClient, filteredValidation.definition!, {
      indexerId: "date-filtered-def",
      indexerName: "Date Filtered Definition",
      baseUrl: base,
      settings: { apikey: "sekrit" },
    });
    const filteredResults = await filteredClient.search({ mode: "search", q: "dates" });
    expect(filteredResults.map(({ title, publishDate }) => [title, publishDate])).toEqual([
      ["valid", "2002-10-02T13:00:00.000Z"],
      ["valid-offset", "2026-08-20T08:00:00.000Z"],
      ["valid-offset-free", "2026-08-20T10:00:00.000Z"],
      ["missing", null],
      ["malformed", null],
      ["impossible-iso", null],
      ["impossible-iso-24-hour", null],
      ["impossible-time", null],
      ["impossible-rfc", null],
      ["impossible-timezone", null],
      ["date-prefix-junk", null],
      ["impossible-month-first", null],
      ["impossible-year-first-name", null],
      ["impossible-year-first-numeric", null],
      ["impossible-space-year-first", null],
      ["impossible-dashed-day-first", null],
      ["impossible-dashed-month-first", null],
    ]);
  });

  it("executes an HTML definition with cheerio selectors and attribute extraction", async () => {
    const validation = validateDefinition(parseYaml(HTML_DEFINITION(base)));
    expect(validation.valid).toBe(true);
    const client = new DefinitionClient(httpClient, validation.definition!, {
      indexerId: "d2",
      indexerName: "Mock HTML",
      baseUrl: base,
      settings: {},
    });
    const results = await client.search({ mode: "search", q: "iso" });
    expect(results).toHaveLength(2);
    expect(results[0]!.title).toBe("Ubuntu.24.04.ISO");
    expect(results[0]!.downloadUrl).toBe(`${base}/download/1.torrent`);
    expect(results[0]!.sizeBytes).toBe(Math.round(5.2 * 1024 ** 3));
    expect(results[0]!.seeders).toBe(1204); // comma filter applied
    expect(results[0]!.guid).toContain("/download/1.torrent");
  });

  it("performs a post login and reuses the session cookie", async () => {
    const yaml = `
id: mock-login
name: Mock Login Tracker
language: en-US
type: private
links: [${base}]
caps:
  categorymappings: []
  modes: {search: [q]}
settings:
  - {name: username, type: text}
  - {name: password, type: password}
login:
  method: post
  path: /login
  inputs:
    username: "{{ .Config.username }}"
    password: "{{ .Config.password }}"
search:
  paths:
    - path: /private/search
      response: {type: json}
  inputs:
    q: "{{ .Keywords }}"
  rows: {selector: data.results}
  fields:
    title: {selector: name}
    download: {selector: download_path}
`;
    const validation = validateDefinition(parseYaml(yaml));
    expect(validation.valid).toBe(true);
    const client = new DefinitionClient(httpClient, validation.definition!, {
      indexerId: "d3",
      indexerName: "Mock Login",
      baseUrl: base,
      settings: { username: "alice", password: "s3cret" },
    });
    const results = await client.search({ mode: "search", q: "x" });
    expect(results).toHaveLength(1);
    expect(results[0]!.title).toBe("Private.Release");
  });
});

describe("definition store provenance", () => {
  let dbCtx: TestDbContext;
  beforeEach(async () => {
    dbCtx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await dbCtx.cleanup();
  });

  it("imports with sha256 + source provenance; invalid definitions keep their errors", async () => {
    const store = new DefinitionStore(dbCtx.handle.db);
    const yaml = JSON_DEFINITION("https://tracker.example");
    const row = await store.import(yaml, "https://defs.example/mock-json.yml");
    expect(row.schema_valid).toBe(1);
    expect(row.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(row.source_url).toBe("https://defs.example/mock-json.yml");

    const loaded = await store.get("mock-json");
    expect(loaded!.definition.name).toBe("Mock JSON Tracker");

    const invalid = await store.import("id: BAD ID\nname: nope", null);
    expect(invalid.schema_valid).toBe(0);
    expect(JSON.parse(invalid.validation_errors!)).not.toHaveLength(0);
    expect(await store.get(invalid.id)).toBeNull(); // never instantiable

    const list = await store.list();
    expect(list).toHaveLength(2);
  });
});

describe("filter + size primitives", () => {
  it("applies the filter subset", () => {
    expect(
      applyFilters(" Hello,World ", [{ name: "trim" }, { name: "replace", args: [",", " "] }])
    ).toBe("Hello World");
    expect(applyFilters("a|b|c", [{ name: "split", args: ["|", 1] }])).toBe("b");
    expect(applyFilters("/download.php?id=42&key=x", [{ name: "querystring", args: "id" }])).toBe(
      "42"
    );
    expect(applyFilters("Size: 4.7 GB", [{ name: "regexp", args: "([\\d.]+ GB)" }])).toBe("4.7 GB");
    expect(applyFilters(`${"a".repeat(200_000)}!`, [{ name: "regexp", args: "(a+)+$" }])).toBe("");
    expect(applyFilters("abcdef", [{ name: "regexp", args: "abc(?=def)" }])).toBe("abc");
    expect(applyFilters("abc", [{ name: "regexp", args: "x".repeat(513) }])).toBe("");
    expect(
      applyFilters("x", [
        { name: "prepend", args: "pre-" },
        { name: "append", args: "-post" },
      ])
    ).toBe("pre-x-post");
  });

  it("parses human sizes", () => {
    expect(parseSize("1024")).toBe(1024);
    expect(parseSize("1 KB")).toBe(1024);
    expect(parseSize("24.5 GB")).toBe(Math.round(24.5 * 1024 ** 3));
    expect(parseSize("1.5 TiB")).toBe(Math.round(1.5 * 1024 ** 4));
    expect(parseSize("not a size")).toBeNull();
    expect(parseSize("1,234.50 MiB")).toBe(1234.5 * 1024 ** 2);
    expect(parseSize("1,024")).toBe(1024);
    for (const invalid of ["", "-1", "1e9", "2,3,4 MB", "0x12", "9007199254740992", "999999999 TiB"]) {
      expect(parseSize(invalid)).toBeNull();
    }
  });
});
