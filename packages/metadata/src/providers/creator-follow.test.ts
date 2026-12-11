import { createServer, type Server } from "node:http";
import { afterEach, beforeEach, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { TmdbProvider } from "./tmdb.js";
import { OpenLibraryProvider } from "./openlibrary.js";
import { RateLimitError } from "../governance.js";
let server: Server, base: string, requests: string[], response: (url: URL) => unknown;
let status = 200;
beforeEach(async () => {
  status = 200;
  requests = [];
  response = () => ({});
  server = createServer((req, res) => {
    const url = new URL(req.url!, "http://fixture");
    requests.push(url.pathname + url.search);
    res
      .writeHead(status, { "content-type": "application/json", "retry-after": "4" })
      .end(JSON.stringify(response(url)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(() => server.close());
const http = () =>
  new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0, breakerThreshold: 100 });
it("FE015 OpenLibrary creator reads preserve the native governor Retry-After contract", async () => {
  status = 429;
  const ol = new OpenLibraryProvider(http(), base);
  for (const work of [
    () => ol.searchCreators("author"),
    () => ol.creatorAuthor("OL11A"),
    () => ol.creatorAuthorWorks("OL11A", 0, "2026-11-16"),
  ]) {
    const error = await work().catch((error) => error);
    expect(error).toBeInstanceOf(RateLimitError);
    expect(error).toMatchObject({ provider: "openlibrary", retryAfterMs: 4000 });
  }
});
it("FE015 TMDB credits bind exact person, media type and Director job; only genuine detail status proves undated planned titles", async () => {
  const tmdb = new TmdbProvider(http(), { endpoint: base, getApiKey: async () => "fixture-key" });
  response = (url) =>
    url.pathname.endsWith("combined_credits")
      ? {
          id: 11,
          cast: [
            {
              id: 2,
              media_type: "movie",
              title: "Actor film",
              adult: false,
              release_date: "2027-01-02",
            },
          ],
          crew: [
            {
              id: 3,
              media_type: "movie",
              title: "Directed film",
              job: "Director",
              adult: false,
              release_date: "2027-02-31",
            },
            {
              id: 4,
              media_type: "movie",
              title: "Only writer",
              job: "Writer",
              adult: false,
              release_date: "2027-01-01",
            },
            { id: 5, media_type: "tv", name: "TV director", job: "Director", adult: false },
          ],
        }
      : {
          id: 3,
          title: "Directed film",
          adult: false,
          status: "Post Production",
          release_date: "",
        };
  expect(
    (await tmdb.creatorCredits("11", "actor", "movie", "2026-11-16")).map(
      (entry) => entry.providerId
    )
  ).toEqual(["2"]);
  const credits = await tmdb.creatorCredits("11", "director", "movie", "2026-11-16");
  expect(credits).toMatchObject([
    { providerId: "3", date: null, year: null, announcement: "unknown" },
  ]);
  expect(await tmdb.creatorTitleEvidence("movie", "3", "2026-11-16")).toMatchObject({
    date: null,
    year: null,
    announcement: "planned",
  });
  response = () => ({ id: 12, cast: [], crew: [] });
  await expect(tmdb.creatorCredits("11", "director", "movie", "2026-11-16")).rejects.toThrow(
    "incomplete"
  );
});
it("FE015 OpenLibrary author pages preserve year-only facts and exact author bindings; redirects/partial pages are unknown", async () => {
  const ol = new OpenLibraryProvider(http(), base);
  response = (url) =>
    url.pathname.endsWith("works.json")
      ? {
          size: 3,
          entries: [
            {
              key: "/works/OL501W",
              title: "Future book",
              first_publish_date: "2027",
              authors: [{ author: { key: "/authors/OL11A" } }],
            },
            {
              key: "/works/OL502W",
              title: "Other author",
              first_publish_date: "2028",
              authors: [{ author: { key: "/authors/OL12A" } }],
            },
            {
              key: "/works/OL503W",
              title: "Fuzzy date",
              first_publish_date: "Spring 2027",
              authors: [{ author: { key: "/authors/OL11A" } }],
            },
          ],
        }
      : { key: "/authors/OL11A", name: "Exact author" };
  expect(await ol.creatorAuthor("OL11A")).toMatchObject({
    personId: "OL11A",
    name: "Exact author",
  });
  const page = await ol.creatorAuthorWorks("OL11A", 0, "2026-11-16");
  expect(page.nextOffset).toBe(0);
  expect(page.entries).toMatchObject([
    { providerId: "OL501W", date: null, year: 2027, announcement: "future-year" },
    { providerId: "OL503W", date: null, year: null, announcement: "unknown" },
  ]);
  expect(requests[1]).toBe("/authors/OL11A/works.json?limit=25&offset=0");
  response = () => ({ key: "/authors/OL12A", name: "Redirected author" });
  await expect(ol.creatorAuthor("OL11A")).rejects.toThrow("identity changed");
  response = () => ({ size: 25, entries: [] });
  await expect(ol.creatorAuthorWorks("OL11A", 0, "2026-11-16")).rejects.toThrow("incomplete");
});
it("FE015 cast cards retain provider role IDs from the existing single enrichment request", async () => {
  response = () => ({
    id: 501,
    title: "Public film",
    credits: {
      cast: [{ id: 11, name: "Actor", character: "Lead", adult: false }],
      crew: [
        { id: 12, name: "Director", job: "Director" },
        { id: 13, name: "Writer", job: "Writer", known_for_department: "Directing" },
      ],
    },
  });
  const tmdb = new TmdbProvider(http(), { endpoint: base, getApiKey: async () => "fixture-key" });
  const result = await tmdb.fetch({ domain: "movie", aliasValue: "501" });
  expect(result.fields.creatorCredits).toEqual([
    { provider: "tmdb", personId: "11", name: "Actor", role: "actor", character: "Lead" },
    { provider: "tmdb", personId: "12", name: "Director", role: "director", character: null },
  ]);
  expect(requests).toHaveLength(1);
  expect(new URL(`http://fixture${requests[0]}`).searchParams.get("append_to_response")).toContain(
    "credits"
  );
});
