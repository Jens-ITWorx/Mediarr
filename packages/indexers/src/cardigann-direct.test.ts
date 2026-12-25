import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { HttpRequestError, type HttpRequester, type SafeRequestOptions, type SafeResponse } from "@mediarr/networking";
import { DefinitionClient, validateDefinition, type DefinitionRuntimeConfig } from "./index.js";
import { parseLayout } from "./definitions/dates.js";
import { definitionRegexExec, definitionRegexReplace, definitionRegexValid } from "./definitions/regex.js";
import { jsonPath, jsonRows, titleHasAllWords } from "./definitions/text.js";

/**
 * What an indexer needs to be searched without a proxy in between: signing in through the site's
 * own form, results spread over several rows, other character sets, .NET dates and patterns, and
 * opening a release through its page. Every definition is written by hand against a made-up site.
 */

const HASH = "0123456789abcdef0123456789abcdef01234567";
const TORRENT = Buffer.from("d8:announce3:url4:infod4:name4:test6:lengthi1eee");

interface Seen {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: string;
  redirect: string | undefined;
}
type Reply = { status?: number; body?: string | Buffer; headers?: Record<string, string | string[]> };

function site(answer: (request: Seen) => Reply | undefined): { http: HttpRequester; seen: Seen[] } {
  const seen: Seen[] = [];
  const request = async (raw: string | URL, options: SafeRequestOptions = {}): Promise<SafeResponse> => {
    const url = new URL(String(raw));
    const entry: Seen = {
      method: options.method ?? "GET", url, headers: options.headers ?? {},
      body: String(options.body ?? ""), redirect: options.redirect,
    };
    seen.push(entry);
    const reply = answer(entry);
    const failed = reply ? reply.status ?? 200 : 404;
    if (!reply || failed >= 400) throw new HttpRequestError(`HTTP ${failed} from ${url.origin}`, url.origin, failed);
    const body = Buffer.isBuffer(reply.body) ? reply.body : Buffer.from(reply.body ?? "", "utf8");
    return {
      statusCode: reply.status ?? 200, headers: reply.headers ?? {}, body, url: url.toString(),
      text: () => body.toString("utf8"), json: () => JSON.parse(body.toString("utf8")) as unknown,
    };
  };
  return { http: { request }, seen };
}

function client(http: HttpRequester, yaml: string, extra: Partial<DefinitionRuntimeConfig> = {}): DefinitionClient {
  const validation = validateDefinition(parseYaml(yaml));
  expect(validation.errors).toEqual([]);
  return new DefinitionClient(http, validation.definition!, {
    indexerId: "direct", indexerName: "Direct", baseUrl: "https://site.example/", settings: {}, ...extra,
  });
}

const definition = (parts: { type?: string; top?: string; search: string }): string => `
id: directSite
name: Direct Site
type: ${parts.type ?? "public"}
links: [https://site.example/]
caps:
  categorymappings: [{id: 1, cat: Movies}, {id: 2, cat: TV/HD, default: true}, {id: 3, cat: PC/Mobile-Android}]
  modes: {search: [q]}
settings:
  - {name: info_flaresolverr, type: info_flaresolverr}
  - {name: cat-id, type: text, default: "7"}
${parts.top ?? ""}
search:
${parts.search}`;

describe(".NET date formats", () => {
  const now = Date.parse("2026-12-25T00:30:00Z");
  it.each([
    ["2026-12-20 18:05:09 +02:00", "yyyy-MM-dd HH:mm:ss zzz", "2026-12-20T16:05:09.000Z"],
    ["Dec 3, 2026, 4 pm -05:00", "MMM d, yyyy, h tt zzz", "2026-12-03T21:00:00.000Z"],
    ["3 December 2026 07:08:09 +00:00", "d MMMM yyyy HH:mm:ss zzz", "2026-12-03T07:08:09.000Z"],
    ["25/12/26", "dd/MM/yy", "2026-12-25T00:00:00.000Z"],
    ["9/4/2026", "M/d/yyyy", "2026-09-04T00:00:00.000Z"],
    // no year: the most recent such day; no day: today
    ["12-31 08:00", "MM-dd HH:mm", "2025-12-31T08:00:00.000Z"],
    ["11/02 08:00", "MM/dd HH:mm", "2026-11-02T08:00:00.000Z"],
    ["12am Dec. 24", "htt MMM. d", "2026-12-24T00:00:00.000Z"],
    ["23:10", "HH:mm", "2026-12-25T23:10:00.000Z"],
  ])("reads %s as %s", (value, layout, expected) => {
    expect(parseLayout(value, layout, now)).toBe(expected);
  });

  it("leaves an impossible or foreign date unknown", () => {
    expect(parseLayout("31/02/2026", "dd/MM/yyyy", now)).toBeNull();
    expect(parseLayout("tomorrow", "yyyy-MM-dd", now)).toBeNull();
  });
});

describe("patterns written for .NET", () => {
  it("runs lookaround and Unicode blocks that RE2 refuses", () => {
    expect(definitionRegexReplace("(?i)\\b(MULTI(?!.*(?:FRENCH|ENGLISH)))\\b", "Film multi 1080p", "MULTI.FRENCH")).toBe("Film MULTI.FRENCH 1080p");
    expect(definitionRegexReplace("(?i)\\b(MULTI(?!.*(?:FRENCH|ENGLISH)))\\b", "Film multi french", "x")).toBe("Film multi french");
    expect(definitionRegexReplace("([\\p{IsCyrillic}\\W]+)", "Дюна / Dune 2021", " ")).toBe(" Dune 2021");
    expect(definitionRegexExec("(?<=Size:\\s)([\\d.]+)", "Size: 4.7 GB")?.[1]).toBe("4.7");
    expect(definitionRegexReplace("(\\d+)x(\\d+)(?!\\d)", "3x07", "S${1}E$2")).toBe("S3E07");
  });

  it("refuses what no engine can read, and stops a pattern that would run away", () => {
    expect(definitionRegexValid("(unclosed")).toBe(false);
    const runaway = "^(?=(a+)+$)b";
    expect(definitionRegexValid(runaway)).toBe(true);
    const started = Date.now();
    for (let i = 0; i < 20; i++) expect(definitionRegexExec(runaway, `${"a".repeat(60)}!`)).toBeNull();
    // one time limit, then the pattern is off
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("JSON answers", () => {
  it("reads array positions, the root and narrowed rows", () => {
    const data = [{ id: "7", user: { name: "ann" } }, { id: "8" }];
    expect(jsonPath(data, "$[0].id")).toBe("7");
    expect(jsonPath({ a: { b: [1, 2] } }, "$.a.b[1]")).toBe(2);
    expect(jsonRows(data, "$")).toHaveLength(2);
    expect(jsonRows(data, "$:has(user.name:contains(an))")).toEqual([data[0]]);
    expect(jsonRows(data, "$:not(user)")).toEqual([data[1]]);
  });

  const listing = definition({
    search: `
  path: "{{ if .Keywords }}q.php?q={{ .Keywords }}&cat={{ join .Categories \\",\\" }}{{ else }}top.json{{ end }}"
  rows: {selector: "$", count: {selector: "$[0].id"}}
  fields:
    title: {selector: name}
    details: {text: "description.php?id=1"}
    infohash: {selector: info_hash}
    date: {selector: added}
    size: {selector: size}
    genre: {selector: tags}
`.replace("path:", "paths:\n    - response: {type: json}\n      path:") });

  it("builds a magnet for a public site that only names the hash", async () => {
    const { http, seen } = site(() => ({
      body: JSON.stringify([{ id: "5", name: "Night & Day 1080p", info_hash: HASH.toUpperCase(), added: "1766620800", size: "1024", tags: ["a", "b"] }]),
    }));
    const [release] = await client(http, listing).search({ mode: "search", q: "night & day", categories: [2000] });
    expect(seen[0]!.url.href).toBe("https://site.example/q.php?q=night%20%26%20day&cat=1");
    expect(release).toMatchObject({ protocol: "torrent", infohash: HASH, downloadUrl: null, sizeBytes: 1024, publishDate: "2025-12-25T00:00:00.000Z" });
    expect(release!.magnetUrl).toMatch(new RegExp(`^magnet:\\?xt=urn:btih:${HASH}&dn=Night%20%26%20Day%201080p&tr=`));
  });

  it("treats a reported count of 0 as no results", async () => {
    const { http } = site(() => ({ body: JSON.stringify([{ id: "0", name: "No results returned" }]) }));
    expect(await client(http, listing).search({ mode: "search", q: "x" })).toEqual([]);
  });

  it("leaves a private site's hash without a magnet, so its tracker is never bypassed", async () => {
    const { http } = site(() => ({ body: JSON.stringify([{ id: "5", name: "Film", info_hash: HASH }]) }));
    const [release] = await client(http, listing.replace("type: public", "type: private")).search({ mode: "search", q: "film" });
    expect(release!.magnetUrl).toBeNull();
  });
});

describe("HTML listings", () => {
  const table = definition({
    search: `
  paths:
    - path: browse-{{ .Config.cat-id }}/{{ .Keywords }}
      categories: ["!", 3]
    - path: apps/{{ .Keywords }}
      categories: [3]
  rows: {selector: "tr.r", after: 1, filters: [{name: andmatch}]}
  allowEmptyInputs: true
  inputs: {page: ""}
  fields:
    title: {selector: a.t, filters: [{name: re_replace, args: ['^(.*) (\\d{4})$', "{{ if .Config.cat-id }}$1 [$2]{{ else }}$1{{ end }}"]}]}
    details: {selector: a.t, attribute: href}
    size: {selector: td.s}
    category: {text: 1}
    category|append: {text: 2}
    date: {selector: td.d, filters: [{name: dateparse, args: "yyyy-MM-dd"}]}
`,
  });

  it("joins result rows, keeps only titles with every word and picks the matching path", async () => {
    const { http, seen } = site(() => ({
      body: `<table>
        <tr class="r"><td><a class="t" href="/t/1">Dune Part Two 2024</a></td></tr>
        <tr class="r"><td class="s">1.5G</td><td class="d">2026-12-01</td></tr>
        <tr class="r"><td><a class="t" href="/t/2">Something Else</a></td></tr>
        <tr class="r"><td class="s">2 GB</td></tr></table>`,
    }));
    const results = await client(http, table).search({ mode: "search", q: "dune part/two" });
    expect(seen.map((request) => request.url.href)).toEqual(["https://site.example/browse-7/dune%20part%2Ftwo?page="]);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      title: "Dune Part Two [2024]", sizeBytes: 1.5 * 1024 ** 3, publishDate: "2026-12-01T00:00:00.000Z", categories: [2000, 5040],
    });
    seen.length = 0;
    await client(http, table).search({ mode: "search", q: "dune", categories: [4070] });
    expect(seen.map((request) => request.url.pathname)).toEqual(["/apps/dune"]);
  });

  it("matches words regardless of accents, case and punctuation", () => {
    expect(titleHasAllWords("The.Amélie.2001.1080p", "amelie 2001")).toBe(true);
    expect(titleHasAllWords("Amelie 1080p", "amelie 2001")).toBe(false);
  });

  it("asks and reads in the site's own character set", async () => {
    const cp1251 = Buffer.from([0xc4, 0xfe, 0xed, 0xe0]); // Дюна
    const { http, seen } = site(() => ({
      body: Buffer.concat([Buffer.from('<table><tr><td><a href="/t/1">'), cp1251, Buffer.from("</a></td></tr></table>")]),
    }));
    const yaml = definition({
      top: "encoding: windows-1251",
      search: `
  paths: [{path: browse.php}]
  inputs: {search: "{{ .Keywords }}"}
  rows: {selector: tr}
  fields: {title: {selector: a}, details: {selector: a, attribute: href}}
`,
    });
    const [release] = await client(http, yaml).search({ mode: "search", q: "Дюна 2" });
    expect(seen[0]!.url.search).toBe("?search=%C4%FE%ED%E0+2");
    expect(release!.title).toBe("Дюна");
  });
});

describe("signing in through the site's form", () => {
  const yaml = definition({
    type: "private",
    top: `
  - {name: username, type: text}
  - {name: password, type: password}
login:
  method: form
  path: login
  form: form#in
  inputs: {username: "{{ .Config.username }}", password: "{{ .Config.password }}"}
  error: [{selector: .danger}]
  test: {path: /, selector: 'a[href="/logout"]'}`,
    search: `
  paths: [{path: list}]
  rows: {selector: li}
  fields: {title: {selector: a}, download: {selector: a, attribute: href}}
`,
  });
  const settings = { username: "ann", password: "s&cret" };

  function tracker() {
    let session = 0;
    let accepted = true;
    const mock = site((request) => {
      const cookie = request.headers["cookie"] ?? "";
      const live = accepted && cookie.includes(`sid=${session}`) && session > 0;
      if (request.url.host !== "site.example") return { body: TORRENT };
      if (request.url.pathname === "/login" && request.method === "GET") {
        return {
          headers: { "set-cookie": ["pre=1; Path=/"] },
          body: '<form id="search"><input name="q"></form><form id="in" action="/takelogin"><input type="hidden" name="token" value="abc"><input name="username"><input name="password" type="password"><input type="checkbox" name="stay"><input type="submit" name="go" value="Go"></form>',
        };
      }
      if (request.url.pathname === "/takelogin") {
        if (new URLSearchParams(request.body).get("password") !== "s&cret") return { body: '<p class="danger">Wrong password</p>' };
        session++;
        accepted = true;
        return { status: 302, headers: { location: "/", "set-cookie": [`sid=${session}; HttpOnly`] } };
      }
      if (request.url.pathname === "/") return { body: live ? '<a href="/logout">out</a>' : "<p>hello</p>" };
      if (!live) return { body: '<form><input name="password" type="password"></form>' };
      if (request.url.pathname === "/list") return { body: `<li><a href="/dl/${session}">Film ${session}</a></li>` };
      return request.url.pathname.startsWith("/dl/") ? { body: TORRENT } : undefined;
    });
    return { ...mock, end: () => { accepted = false; } };
  }

  it("keeps the form's hidden fields and the cookie set on the redirect", async () => {
    const { http, seen } = tracker();
    const direct = client(http, yaml, { settings });
    expect((await direct.search({ mode: "search", q: "" }))[0]!.title).toBe("Film 1");
    const post = seen.find((request) => request.method === "POST")!;
    expect(Object.fromEntries(new URLSearchParams(post.body))).toEqual({ token: "abc", username: "ann", password: "s&cret" });
    expect(post.headers["cookie"]).toBe("pre=1");
    await direct.search({ mode: "search", q: "" });
    expect(seen.filter((request) => request.method === "POST")).toHaveLength(1);
  });

  it("signs in again once when the site ended the session", async () => {
    const { http, seen, end } = tracker();
    const direct = client(http, yaml, { settings });
    await direct.search({ mode: "search", q: "" });
    end();
    expect((await direct.search({ mode: "search", q: "" }))[0]!.title).toBe("Film 2");
    expect(seen.filter((request) => request.method === "POST")).toHaveLength(2);
  });

  it("reports the site's own refusal", async () => {
    const { http } = tracker();
    const report = await client(http, yaml, { settings: { ...settings, password: "no" } }).diagnose({ mode: "search", q: "" });
    expect(report.login).toMatchObject({ required: true, ok: false });
    expect(report.error).toContain("Wrong password");
  });

  it("downloads with the session, and never sends it to another host", async () => {
    const { http, seen } = tracker();
    const direct = client(http, yaml, { settings });
    expect(await direct.resolveDownload("https://site.example/dl/9")).toEqual({ content: TORRENT });
    expect(seen.at(-1)!.headers["cookie"]).toContain("sid=1");
    await direct.resolveDownload("https://elsewhere.example/file.torrent");
    expect(seen.at(-1)!.headers["cookie"]).toBeUndefined();
  });
});

describe("signing in to a site's API", () => {
  const api = definition({
    type: "private",
    top: `login:
  method: token
  path: api/auth
  inputs: {username: "{{ .Config.username }}", pid: "{{ .Config.pid }}"}
  token: {selector: data.token}`,
    search: `
  emptystatus: [404]
  paths: [{path: api/torrents, response: {type: json}}]
  inputs: {search: "{{ .Keywords }}"}
  rows: {selector: data}
  fields:
    title: {selector: file_name}
    download: {selector: download}`,
  });
  const open = (answer: (request: Seen) => Reply | undefined) => {
    const { http, seen } = site(answer);
    return { seen, indexer: client(http, api, { settings: { username: "ann", pid: "p-1" } }) };
  };
  const results = { body: JSON.stringify({ data: [{ file_name: "Film 2026", download: "https://site.example/dl/1" }] }) };

  it("sends the token with every request to the site, and nowhere else", async () => {
    const { indexer, seen } = open(({ url }) => url.pathname === "/api/auth"
      ? { body: JSON.stringify({ data: { token: "abc.def" } }) }
      : url.pathname === "/api/torrents" ? results : { body: TORRENT });
    expect((await indexer.search({ mode: "search", q: "film" })).map((release) => release.title)).toEqual(["Film 2026"]);
    expect(seen[0]).toMatchObject({ method: "POST", body: "username=ann&pid=p-1" });
    expect(seen[0]!.headers["authorization"]).toBeUndefined();
    expect(seen[1]!.headers).toMatchObject({ authorization: "Bearer abc.def" });
    await indexer.resolveDownload("https://site.example/dl/1");
    await indexer.resolveDownload("https://files.example/dl/1");
    expect(seen.map((request) => request.headers["authorization"] ?? null))
      .toEqual([null, "Bearer abc.def", "Bearer abc.def", null]);
  });

  it("asks for a new token once when the old one expired", async () => {
    let issued = 0;
    const { indexer, seen } = open(({ url, headers }) => url.pathname === "/api/auth"
      ? { body: JSON.stringify({ data: { token: `t${++issued}` } }) }
      : headers["authorization"] === "Bearer t1" && seen.length > 2 ? { status: 401 } : results);
    await indexer.search({ mode: "search", q: "film" });
    expect(await indexer.search({ mode: "search", q: "film" })).toHaveLength(1);
    expect(issued).toBe(2);
  });

  it("knows the site's own way of saying nothing was found, and a refused sign-in", async () => {
    const empty = open(({ url }) => url.pathname === "/api/auth" ? { body: JSON.stringify({ data: { token: "t" } }) } : undefined);
    expect(await empty.indexer.search({ mode: "search", q: "film" })).toEqual([]);
    const refused = open(() => ({ body: JSON.stringify({ error: "wrong pid" }) }));
    await expect(refused.indexer.search({ mode: "search", q: "film" })).rejects.toThrow("login did not yield an access token");
    expect(validateDefinition(parseYaml(api.replace("method: token", "method: post"))).errors)
      .toContain("login.token belongs to login.method token, and only there");
  });
});

describe("opening a release through its page", () => {
  const search = `
  paths: [{path: list}]
  rows: {selector: li}
  fields: {title: {selector: a}, details: {selector: a, attribute: href}}
`;
  const bySelector = definition({
    top: `
  - {name: first, type: select, default: "file.example"}
download:
  selectors:
    - {selector: 'a[href*="{{ .Config.first }}"]', attribute: href, filters: [{name: replace, args: ["http:", "https:"]}]}
    - {selector: 'a[href^="magnet:"]', attribute: href}`,
    search,
  });
  const page = `<a href="http://file.example/x.torrent">file</a><a href="magnet:?xt=urn:btih:${HASH}">m</a>`;

  it("uses the release's page as its link and follows the first selector that works", async () => {
    const { http, seen } = site(({ url }) =>
      url.pathname === "/list" ? { body: '<li><a href="/t/1">Film</a></li>' }
      : url.pathname === "/t/1" ? { body: page }
      : { body: TORRENT });
    const direct = client(http, bySelector);
    const [release] = await direct.search({ mode: "search", q: "" });
    expect(release!.downloadUrl).toBe("https://site.example/t/1");
    expect(await direct.resolveDownload(release!.downloadUrl!)).toEqual({ content: TORRENT });
    expect(seen.at(-1)!.url.href).toBe("https://file.example/x.torrent");
  });

  it("falls back to the magnet when the file host answers with a page", async () => {
    const { http } = site(({ url }) => (url.pathname === "/t/1" ? { body: page } : { body: "<html>busy</html>" }));
    expect(await client(http, bySelector).resolveDownload("https://site.example/t/1")).toEqual({ magnetUrl: `magnet:?xt=urn:btih:${HASH}` });
  });

  it("explains why nothing could be added", async () => {
    const { http } = site(() => ({ body: "<html>gone</html>" }));
    expect(await client(http, bySelector).resolveDownload("https://site.example/t/1")).toEqual({ rejected: expect.stringContaining("no download link") });
    const plain = client(http, definition({ search }));
    expect(await plain.resolveDownload("https://site.example/f.torrent")).toEqual({ rejected: expect.stringContaining("page instead of a torrent file") });
  });

  it("reads the hash from the page", async () => {
    const yaml = definition({
      top: `
download:
  infohash:
    hash: {selector: "td:contains('Info Hash:') ~ td", filters: [{name: regexp, args: "([A-F|a-f|0-9]{40})"}]}
    title: {selector: h1, filters: [{name: trim}, {name: validfilename}]}`,
      search,
    });
    const { http } = site(() => ({ body: `<h1> Book: One </h1><table><tr><td>Info Hash:</td><td> ${HASH} </td></tr></table>` }));
    const resolved = await client(http, yaml).resolveDownload("https://site.example/t/1");
    expect(resolved).toEqual({ magnetUrl: expect.stringMatching(new RegExp(`^magnet:\\?xt=urn:btih:${HASH}&dn=Book_%20One&tr=`)) });
  });

  it("captures a redirect to a magnet and uses the plain transport for files", async () => {
    const proxied = site(() => ({ body: "<html>solved page</html>" }));
    const plain = site(() => ({ status: 302, headers: { location: `magnet:?xt=urn:btih:${HASH}` } }));
    const direct = client(proxied.http, definition({ search }), { downloadHttp: plain.http });
    expect(await direct.resolveDownload("https://site.example/get/1")).toEqual({ magnetUrl: `magnet:?xt=urn:btih:${HASH}` });
    expect(plain.seen[0]!.redirect).toBe("capture-magnet");
    expect(proxied.seen).toHaveLength(0);
  });
});
