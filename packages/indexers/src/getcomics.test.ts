import { describe, expect, it } from "vitest";
import { HttpRequestError, type HttpRequester } from "@mediarr/networking";
import { GetComicsClient, decodeHtmlEntities, parseGetComicsSearch, parseGetComicsSize } from "./getcomics.js";
import { SearchPlanner } from "./planner.js";

/** GetComics search: WordPress result pages become "direct" releases pointing at the post page. */

function article(slug: string, title: string, size: string, date: string): string {
  return `<article id="post-1" class="post type-post"><div class="post-header-image"><a href="https://getcomics.org/other-comics/${slug}/"><img alt="${title}"></a></div>
<div class="post-info"><a class="post-category" href="https://getcomics.org/cat/other-comics/">Other Comics</a>
<h1 class="post-title"><a href="https://getcomics.org/other-comics/${slug}/">${title}</a></h1>
<p class="post-excerpt"><p style="text-align: center;"><strong>Year : </strong>2023 | <strong>Size :</strong> ${size}</p>Uh-oh.</p>
<ul class="post-meta"><li class="post-meta-date"><a href="https://getcomics.org/other-comics/${slug}/"><time datetime="${date}">3 years ago</time></a></li></ul></div></article>`;
}

const PAGE_ONE = `<main>${article("saga-66-2023", "Saga #66 (2023)", "38 MB", "2023-09-22")}
${article("saga-vol-1-tpb", "Saga Vol. 1 &#8211; 11 (TPB) (2012 &#8211; 2023)", "1.2 GB", "2023-10-01")}
<article><h1 class="post-title"><a href="https://getcomics.org/cat/marvel/">Marvel</a></h1></article>
<article><h1 class="post-title"><a href="https://evil.example/saga-66/">Saga #66 (2023)</a></h1></article>
</main><nav class="pagination pagination-standard"><a href="https://getcomics.org/page/2/?s=saga+66" class="pagination-button pagination-older">Older Posts</a></nav>`;
const PAGE_TWO = `<main>${article("saga-66-variant-2023", "Saga #66 Variant (2023)", "40 MB", "2023-09-23")}</main>`;

function fakeHttp(pages: Record<string, string>): { http: HttpRequester; urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    http: {
      async request(raw) {
        const url = raw.toString();
        urls.push(url);
        const body = pages[url];
        if (body === undefined) throw new HttpRequestError("HTTP 404", url, 404);
        const buffer = Buffer.from(body);
        return { statusCode: 200, headers: {}, body: buffer, url, text: () => body, json: () => JSON.parse(body) as unknown };
      },
    },
  };
}

const config = { indexerId: "gc", indexerName: "GetComics", url: "https://getcomics.org" };

describe("GetComics search parsing", () => {
  it("reads post titles, sizes and dates and ignores listings and other hosts", () => {
    expect(parseGetComicsSearch(PAGE_ONE, "https://getcomics.org/")).toEqual([
      {
        title: "Saga #66 (2023)",
        url: "https://getcomics.org/other-comics/saga-66-2023/",
        sizeBytes: 38 * 1024 * 1024,
        publishDate: "2023-09-22T00:00:00.000Z",
      },
      {
        title: "Saga Vol. 1 – 11 (TPB) (2012 – 2023)",
        url: "https://getcomics.org/other-comics/saga-vol-1-tpb/",
        sizeBytes: Math.round(1.2 * 1024 ** 3),
        publishDate: "2023-10-01T00:00:00.000Z",
      },
    ]);
  });

  it("decodes entities and sizes", () => {
    expect(decodeHtmlEntities("Batman &amp; Robin &#8211; &#x2014; &hellip;")).toBe("Batman & Robin – — …");
    expect(parseGetComicsSize("900 KB")).toBe(900 * 1024);
    expect(parseGetComicsSize("2,5 GB")).toBe(Math.round(2.5 * 1024 ** 3));
    expect(parseGetComicsSize("unknown")).toBeNull();
  });
});

describe("GetComicsClient", () => {
  it("searches series plus issue, follows the older-posts page and returns direct releases", async () => {
    const { http, urls } = fakeHttp({
      "https://getcomics.org/?s=Saga+66": PAGE_ONE,
      "https://getcomics.org/page/2/?s=Saga+66": PAGE_TWO,
    });
    const client = new GetComicsClient(http, config);
    const releases = await client.search({ mode: "search", q: "Saga", issue: "66", categories: [7030] });
    expect(urls).toEqual(["https://getcomics.org/?s=Saga+66", "https://getcomics.org/page/2/?s=Saga+66"]);
    expect(releases.map((release) => release.title)).toEqual([
      "Saga #66 (2023)",
      "Saga Vol. 1 – 11 (TPB) (2012 – 2023)",
      "Saga #66 Variant (2023)",
    ]);
    expect(releases[0]).toMatchObject({
      protocol: "direct",
      indexerId: "gc",
      guid: "https://getcomics.org/other-comics/saga-66-2023/",
      downloadUrl: "https://getcomics.org/other-comics/saga-66-2023/",
      magnetUrl: null,
      infohash: null,
      categories: [7030],
    });
  });

  it("stays out of searches for other media and empty queries", async () => {
    const { http, urls } = fakeHttp({});
    const client = new GetComicsClient(http, config);
    expect(await client.search({ mode: "search", q: "Dune", categories: [2000] })).toEqual([]);
    expect(await client.search({ mode: "search", q: "  " })).toEqual([]);
    expect(urls).toEqual([]);
  });

  it("reports a failing first page and treats a missing later page as the end", async () => {
    const failing = new GetComicsClient(fakeHttp({}).http, config);
    await expect(failing.search({ mode: "search", q: "Saga" })).rejects.toThrow();
    const onePage = new GetComicsClient(
      fakeHttp({ "https://getcomics.org/?s=Saga": PAGE_ONE }).http,
      config
    );
    expect(await onePage.search({ mode: "search", q: "Saga" })).toHaveLength(2);
  });

  it("refuses a non-https site address", async () => {
    const client = new GetComicsClient(fakeHttp({}).http, { ...config, url: "http://getcomics.org" });
    await expect(client.search({ mode: "search", q: "Saga" })).rejects.toThrow(/https/);
  });
});

describe("comic issue in search plans", () => {
  const caps = {
    search: { available: true, params: ["q"] },
    tvSearch: { available: false, params: [] },
    movieSearch: { available: false, params: [] },
    musicSearch: { available: false, params: [] },
    bookSearch: { available: false, params: [] },
    categories: [7030],
  };
  const planner = new SearchPlanner({} as never, () => {
    throw new Error("unused");
  });

  it("passes the issue separately for comics only, leaving the text query unchanged", () => {
    const comic = planner.buildQueries({ domain: "comic", granularity: "item", title: "Saga", issue: "66", categories: [7030] }, caps);
    expect(comic[0]!.query).toEqual({ mode: "search", q: "Saga", issue: "66", categories: [7030] });
    const book = planner.buildQueries({ domain: "book", granularity: "item", title: "Saga", issue: "66" }, caps);
    expect(book[0]!.query).toEqual({ mode: "search", q: "Saga" });
  });
});
