import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { SafeHttpClient } from "@mediarr/networking";
import { applyFilters, DefinitionClient, validateDefinition } from "./index.js";
import { parseTemplate, renderTemplate, templateIssue, type TemplateContext } from "./definitions/template.js";
import { parseFuzzyTime, parseLayout, parseTimeAgo } from "./definitions/dates.js";

/**
 * Cardigann-v11 compatibility of the clean-room runtime (ADR 0002). Every definition here is
 * written by hand for Mediarr against a local mock site; none is copied from a third-party catalog.
 */

const httpClient = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 });

const ctx = (overrides: Partial<TemplateContext> = {}): TemplateContext => ({
  keywords: "dune part two",
  query: { mode: "movie", q: "dune part two", imdbid: "tt15239678", season: 2, ep: 5 },
  config: { sitelink: "https://site.example/", freeleech: "true", sort: "seeders", empty: "" },
  categories: ["10", "12"],
  today: new Date("2026-12-17T10:00:00Z"),
  ...overrides,
});

describe("template subset", () => {
  it("renders if/else-if/else, Query fields, join, re_replace, Today and range", () => {
    expect(renderTemplate("{{ if .Keywords }}q={{ .Keywords }}{{ else }}browse{{ end }}", ctx())).toBe("q=dune part two");
    expect(renderTemplate("{{ if .Keywords }}q{{ else }}browse{{ end }}", ctx({ keywords: "" }))).toBe("browse");
    expect(renderTemplate("{{ if .Query.IMDBID }}{{ .Query.IMDBIDShort }}{{ end }}", ctx())).toBe("15239678");
    expect(renderTemplate("S{{ .Query.Season }}E{{ .Query.Ep }}", ctx())).toBe("S2E5");
    expect(renderTemplate('{{ join .Categories "," }}', ctx())).toBe("10,12");
    expect(renderTemplate('{{ re_replace .Keywords "\\\\s+" "." }}', ctx())).toBe("dune.part.two");
    expect(renderTemplate("{{ .Today.Year }}", ctx())).toBe("2026");
    expect(renderTemplate("{{ range .Categories }}cat[]={{ . }}&{{ end }}", ctx())).toBe("cat[]=10&cat[]=12&");
    expect(renderTemplate("{{ range .Categories }}x{{ else }}none{{ end }}", ctx({ categories: [] }))).toBe("none");
    expect(
      renderTemplate('{{ if eq .Config.sort "date" }}d{{ else if eq .Config.sort "seeders" }}s{{ else }}n{{ end }}', ctx())
    ).toBe("s");
    expect(renderTemplate("{{ if and .Config.freeleech (not .Config.empty) }}fl{{ end }}", ctx())).toBe("fl");
    expect(renderTemplate("{{ if or .Config.empty .Keywords }}y{{ end }}", ctx())).toBe("y");
    expect(renderTemplate('{{ if ne .Config.sort "seeders" }}x{{ else }}same{{ end }}', ctx())).toBe("same");
    expect(renderTemplate("a {{- .Config.sort -}} b", ctx())).toBe("aseedersb");
    expect(renderTemplate("{{/* a comment */}}{{ .Config.sitelink }}", ctx())).toBe("https://site.example/");
    expect(renderTemplate("{{ .Result.title }}!", ctx({ result: { title: "T" } }))).toBe("T!");
  });

  it("names every construct outside the subset", () => {
    expect(templateIssue("{{ .Keywords | urlquery }}")).toContain('pipeline "|"');
    expect(templateIssue('{{ printf "%s" .Keywords }}')).toContain('function "printf"');
    expect(templateIssue("{{ $x := .Keywords }}")).toContain("variables");
    expect(templateIssue("{{ with .Keywords }}x{{ end }}")).toContain("with");
    expect(templateIssue("{{ .Unknown }}")).toContain('".Unknown"');
    expect(templateIssue("{{ if .Keywords }}open")).toContain('without matching "end"');
    expect(templateIssue('{{ re_replace .Keywords "(open" "" }}')).toContain("re_replace pattern");
    expect(templateIssue("{{ .Keywords }}")).toBeNull();
    expect(() => parseTemplate("{{ end }}")).toThrow(/unexpected/);
  });
});

describe("filter subset", () => {
  it("applies the common Cardigann filters", () => {
    expect(applyFilters("Dune: Part Two", [{ name: "re_replace", args: ["[^a-zA-Z0-9]+", " "] }])).toBe("Dune Part Two");
    expect(applyFilters("2026.12.17", [{ name: "re_replace", args: ["(\\d+)\\.(\\d+)\\.(\\d+)", "$3-$2-${1}"] }])).toBe("17-12-2026");
    expect(applyFilters("a/b/c", [{ name: "split", args: ["/", -1] }])).toBe("c");
    expect(applyFilters("--x--", [{ name: "trim", args: "-" }])).toBe("x");
    expect(applyFilters("a%20b+c", [{ name: "urldecode" }])).toBe("a b c");
    expect(applyFilters("a b", [{ name: "urlencode" }])).toBe("a%20b");
    expect(applyFilters("Tom &amp; Jerry &#39;s", [{ name: "htmldecode" }])).toBe("Tom & Jerry 's");
    expect(applyFilters("Amélie", [{ name: "diacritics", args: "replace" }])).toBe("Amelie");
    expect(applyFilters("17-12-2026 08:30", [{ name: "dateparse", args: "02-01-2006 15:04" }])).toBe("2026-12-17T08:30:00.000Z");
    expect(applyFilters("Dec 7, 2026 3:04 PM", [{ name: "dateparse", args: "Jan 2, 2006 3:04 PM" }])).toBe("2026-12-07T15:04:00.000Z");
    expect(applyFilters("31-02-2026 08:30", [{ name: "dateparse", args: "02-01-2006 15:04" }])).toBe("");
    expect(applyFilters("garbage", [{ name: "timeago" }])).toBe("");
  });

  it("reads relative and fuzzy dates", () => {
    const now = Date.parse("2026-12-17T12:00:00Z");
    expect(parseTimeAgo("3 hours ago", now)).toBe("2026-12-17T09:00:00.000Z");
    expect(parseTimeAgo("1 day, 2 hours ago", now)).toBe("2026-12-16T10:00:00.000Z");
    expect(parseTimeAgo("an hour ago", now)).toBe("2026-12-17T11:00:00.000Z");
    expect(parseTimeAgo("yesterday", now)).toBe("2026-12-16T12:00:00.000Z");
    expect(parseTimeAgo("3 fortnights ago", now)).toBeNull();
    expect(parseFuzzyTime("Today 08:15", now)).toBe("2026-12-17T08:15:00.000Z");
    expect(parseFuzzyTime("yesterday, 11:00 pm", now)).toBe("2026-12-16T23:00:00.000Z");
    expect(parseFuzzyTime("5 mins ago", now)).toBe("2026-12-17T11:55:00.000Z");
    expect(parseFuzzyTime("2026-12-01 10:00", now)).toBe("2026-12-01T10:00:00.000Z");
    expect(parseLayout("2026-12-17T10:00:00+02:00", "2006-01-02T15:04:05-07:00")).toBe("2026-12-17T08:00:00.000Z");
  });
});

const COMPAT_DEFINITION = (base: string): string => `
id: compat-html
name: Compat HTML Site
type: public
links: [${base}/]
caps:
  categorymappings:
    - {id: 10, cat: Movies/HD, desc: "HD films"}
    - {id: 20, cat: TV/HD, desc: "HD series"}
  modes:
    search: [q]
    tv-search: [q, season, ep]
settings:
  - {name: sort, type: select, default: seeders, options: {seeders: Seeders, added: Added}}
search:
  headers:
    x-compat: ["mediarr-{{ .Config.sort }}"]
  keywordsfilters:
    - name: re_replace
      args: ["[^a-zA-Z0-9]+", " "]
    - name: trim
  paths:
    - path: "{{ if .Keywords }}movies/search{{ else }}movies/browse{{ end }}"
      categories: [10]
      inputs:
        q: "{{ .Keywords }}"
        "$raw": "{{ range .Categories }}c{{ . }}=1&{{ end }}"
    - path: tv/search
      categories: [20]
      inheritinputs: false
      inputs:
        term: '{{ re_replace .Keywords "\\\\s+" "+" }}'
        year: "{{ .Today.Year }}"
  inputs:
    order: "{{ .Config.sort }}"
    cats: '{{ join .Categories "," }}'
  rows:
    selector: table.list tr.item
    remove: span.ad
  fields:
    _id:
      selector: a.title
      attribute: href
      filters:
        - {name: regexp, args: "id=(\\\\d+)"}
    title:
      selector: a.title
      remove: em
    details:
      text: "{{ .Config.sitelink }}details.php?id={{ .Result._id }}"
    download:
      text: "/dl/{{ .Result._id }}.torrent"
    category:
      selector: td.cat
    size:
      selector: td.size
    date:
      selector: td.added
      filters:
        - name: timeago
    seeders:
      selector: td.seeds
    leechers:
      selector: td.peers
      optional: true
      default: "0"
    downloadvolumefactor:
      case:
        img.free: 0
        "*": 1
`;

const page = (rows: { id: number; title: string; cat: number; free?: boolean }[]) => `
<html><body><table class="list">
${rows
  .map(
    (row) => `<tr class="item">
  <td><a class="title" href="/details.php?id=${row.id}">${row.title}<em> [new]</em></a><span class="ad">AD</span></td>
  <td class="cat">${row.cat}</td><td class="size">1.5 GB</td><td class="added">2 hours ago</td>
  <td class="seeds">12</td>${row.free ? '<td><img class="free"></td>' : ""}
</tr>`
  )
  .join("\n")}
</table></body></html>`;

describe("Cardigann-compatible runtime", () => {
  let server: http.Server;
  let base: string;
  const requests: { path: string; query: string; headers: http.IncomingHttpHeaders }[] = [];

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      requests.push({ path: url.pathname, query: url.search, headers: req.headers });
      if (url.pathname === "/movies/search" || url.pathname === "/movies/browse") {
        res.writeHead(200, { "content-type": "text/html" }).end(
          page([
            { id: 1, title: "Dune.Part.Two.2024.1080p", cat: 10, free: true },
            { id: 2, title: "Arrival.2016.1080p", cat: 10 },
          ])
        );
      } else if (url.pathname === "/tv/search") {
        res.writeHead(200, { "content-type": "text/html" }).end(page([{ id: 3, title: "Show.S02E05.1080p", cat: 20 }]));
      } else if (url.pathname === "/empty") {
        res.writeHead(200, { "content-type": "text/html" }).end("<html><body><p>nothing</p></body></html>");
      } else if (url.pathname === "/login") {
        res.writeHead(200, { "content-type": "text/html" }).end('<div class="error">Wrong password</div>');
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("validates the hand-written compatibility definition as ready", () => {
    const validation = validateDefinition(parseYaml(COMPAT_DEFINITION(base)));
    expect(validation.errors).toEqual([]);
    expect(validation.status).toBe("ready");
  });

  it("runs every applicable search path with its own categories and inputs and merges results", async () => {
    const definition = validateDefinition(parseYaml(COMPAT_DEFINITION(base))).definition!;
    const client = new DefinitionClient(httpClient, definition, {
      indexerId: "compat", indexerName: "Compat", baseUrl: base, settings: {},
    });
    requests.length = 0;
    const results = await client.search({ mode: "search", q: "Dune: Part Two!" });
    expect(requests.map((r) => r.path)).toEqual(["/movies/search", "/tv/search"]);
    const movies = new URLSearchParams(requests[0]!.query);
    expect(movies.get("q")).toBe("Dune Part Two");
    expect(movies.get("order")).toBe("seeders"); // setting default
    expect(requests[0]!.headers["x-compat"]).toBe("mediarr-seeders");
    const tv = new URLSearchParams(requests[1]!.query);
    expect(tv.get("term")).toBe("Dune+Part+Two");
    expect(tv.get("year")).toBe(String(new Date().getUTCFullYear()));
    expect(tv.has("order")).toBe(false); // inheritinputs: false

    expect(results.map((r) => r.title)).toEqual(["Dune.Part.Two.2024.1080p", "Arrival.2016.1080p", "Show.S02E05.1080p"]);
    const [first] = results;
    expect(first!.guid).toBe(`${base}/details.php?id=1`);
    expect(first!.downloadUrl).toBe(`${base}/dl/1.torrent`);
    expect(first!.categories).toEqual([2040]);
    expect(first!.flags).toEqual(["freeleech"]);
    expect(results[1]!.flags).toEqual([]);
    expect(first!.leechers).toBe(0);
    expect(first!.sizeBytes).toBe(Math.round(1.5 * 1024 ** 3));
    expect(first!.publishDate).not.toBeNull();
    expect(results[2]!.categories).toEqual([5040]);
  });

  it("selects paths by requested category and maps Torznab categories to site ids", async () => {
    const definition = validateDefinition(parseYaml(COMPAT_DEFINITION(base))).definition!;
    const client = new DefinitionClient(httpClient, definition, {
      indexerId: "compat", indexerName: "Compat", baseUrl: base, settings: { sort: "added" },
    });
    requests.length = 0;
    const results = await client.search({ mode: "movie", q: "", categories: [2000] });
    expect(requests.map((r) => r.path)).toEqual(["/movies/browse"]);
    const query = new URLSearchParams(requests[0]!.query);
    expect(query.get("cats")).toBe("10");
    expect(query.get("c10")).toBe("1"); // $raw
    expect(query.get("order")).toBe("added");
    expect(results).toHaveLength(2);
  });

  it("diagnoses a real test search: requests, rows, titles and selectors that found nothing", async () => {
    const yaml = COMPAT_DEFINITION(base).replace("selector: td.peers", "selector: td.missing-peers");
    const definition = validateDefinition(parseYaml(yaml)).definition!;
    const client = new DefinitionClient(httpClient, definition, {
      indexerId: "compat", indexerName: "Compat", baseUrl: base, settings: {},
    });
    const report = await client.diagnose({ mode: "search", q: "dune" });
    expect(report.error).toBeNull();
    expect(report.login).toEqual({ required: false, ok: null, message: null });
    expect(report.requests.map((r) => [r.path, r.statusCode, r.ok])).toEqual([
      ["/movies/search", 200, true],
      ["/tv/search", 200, true],
    ]);
    expect(report.requests.every((r) => !r.path.includes("?"))).toBe(true);
    expect(report.rows).toBe(3);
    expect(report.releases).toBe(3);
    expect(report.titles[0]).toBe("Dune.Part.Two.2024.1080p");
    expect(report.emptySelectors).toEqual(["search.fields.leechers"]);
  });

  it("reports a failed request with its HTTP status and an empty rows selector", async () => {
    const missing = COMPAT_DEFINITION(base).replace("movies/search", "nowhere").replace("path: tv/search", "path: empty");
    const definition = validateDefinition(parseYaml(missing)).definition!;
    const client = new DefinitionClient(httpClient, definition, {
      indexerId: "compat", indexerName: "Compat", baseUrl: base, settings: {},
    });
    const failed = await client.diagnose({ mode: "search", q: "dune" });
    expect(failed.requests[0]).toMatchObject({ path: "/nowhere", ok: false, statusCode: 404 });
    expect(failed.error).toBeTruthy();

    const emptyOnly = COMPAT_DEFINITION(base).replace("movies/search", "empty").replace("path: tv/search", "path: empty");
    const empty = await new DefinitionClient(httpClient, validateDefinition(parseYaml(emptyOnly)).definition!, {
      indexerId: "compat", indexerName: "Compat", baseUrl: base, settings: {},
    }).diagnose({ mode: "search", q: "dune" });
    expect(empty.error).toBeNull();
    expect(empty.rows).toBe(0);
    expect(empty.emptySelectors).toEqual(["search.rows.selector"]);
  });

  it("reports a rejected login by the definition's error selector", async () => {
    const yaml = COMPAT_DEFINITION(base)
      .replace("type: public", "type: private")
      .replace(
        "search:\n  headers:",
        `login:
  method: post
  path: /login
  inputs: {username: "{{ .Config.username }}", password: "{{ .Config.password }}"}
  error:
    - selector: div.error
search:
  headers:`
      );
    const validation = validateDefinition(parseYaml(yaml));
    expect(validation.status).toBe("ready");
    const report = await new DefinitionClient(httpClient, validation.definition!, {
      indexerId: "compat", indexerName: "Compat", baseUrl: base, settings: { username: "a", password: "b" },
    }).diagnose({ mode: "search", q: "dune" });
    expect(report.login.ok).toBe(false);
    expect(report.login.message).toContain("Wrong password");
    expect(report.requests.map((r) => r.purpose)).toEqual(["login"]);
  });
});

describe("compatibility status", () => {
  const minimal = (extra: string) => `
id: status-check
name: Status Check
type: public
links: [https://site.example/]
caps:
  categories: {"1": Movies, "2": TV}
  modes: {search: [q]}
search:
  paths: [{path: /s}]
  rows: {selector: tr}
  fields:
    title: {selector: a}
${extra}`;

  it("accepts the caps.categories shorthand as category mappings", () => {
    const validation = validateDefinition(parseYaml(minimal("")));
    expect(validation.status).toBe("ready");
    expect(validation.definition!.caps.categorymappings).toEqual([
      { id: "1", cat: "Movies" },
      { id: "2", cat: "TV" },
    ]);
  });

  it("names unsupported Cardigann features instead of silently ignoring them", () => {
    const before = validateDefinition(parseYaml(minimal("download:\n  before: {path: /thanks}\n  selectors:\n    - selector: a.magnet")));
    expect(before.status).toBe("unsupported");
    expect(before.unsupported.join(" ")).toContain("download.before");

    const headers = validateDefinition(parseYaml(minimal("").replace("rows: {selector: tr}", "rows: {selector: tr, dateheaders: {selector: th}}")));
    expect(headers.unsupported.join(" ")).toContain("search.rows.dateheaders");

    const rowFilter = validateDefinition(parseYaml(minimal("").replace("rows: {selector: tr}", "rows: {selector: tr, filters: [{name: ormatch}]}")));
    expect(rowFilter.unsupported.join(" ")).toContain('unsupported row filter "ormatch"');

    const filter = validateDefinition(
      parseYaml(minimal("").replace("title: {selector: a}", "title: {selector: a, filters: [{name: hexdump}]}"))
    );
    expect(filter.status).toBe("unsupported");
    expect(filter.unsupported.join(" ")).toContain('unsupported filter "hexdump"');

    const selector = validateDefinition(parseYaml(minimal("").replace("title: {selector: a}", 'title: {selector: "a:madeup(1)"}')));
    expect(selector.status).toBe("unsupported");
    expect(selector.unsupported.join(" ")).toContain("a:madeup(1)");

    const captcha = validateDefinition(
      parseYaml(minimal("login:\n  method: form\n  captcha: {type: image}"))
    );
    expect(captcha.status).toBe("unsupported");
    expect(captcha.unsupported.join(" ")).toContain("login.captcha");
  });

  it("keeps schema errors apart as invalid", () => {
    const invalid = validateDefinition(parseYaml(minimal("").replace("links: [https://site.example/]", "links: []")));
    expect(invalid.status).toBe("invalid");
    const badCategory = validateDefinition(parseYaml(minimal("").replace("\"2\": TV", "\"2\": NotACategory")));
    expect(badCategory.status).toBe("invalid");
  });
});
