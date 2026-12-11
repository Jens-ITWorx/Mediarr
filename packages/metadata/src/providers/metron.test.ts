import { describe, expect, it } from "vitest";
import type { HttpRequester } from "@mediarr/networking";
import { CredentialMissingError, MetadataNoMatchError } from "../governance.js";
import { MetronProvider } from "./metron.js";

/** Master TODO 353 — Metron as the alternative comics provider. */
function fake(routes: Record<string, unknown>) {
  const calls: { url: string; auth: string | undefined }[] = [];
  const http = {
    request: async (url: string, init: { headers?: Record<string, string> }) => {
      calls.push({ url, auth: init.headers?.authorization });
      const route = Object.keys(routes).find((path) => url.includes(path));
      const body = route ? routes[route] : {};
      return {
        statusCode: 200,
        headers: {},
        body: Buffer.alloc(0),
        url,
        text: () => "",
        json: () => body,
      };
    },
  } as unknown as HttpRequester;
  return { http, calls };
}
const credential = async () => ({ username: "reader", password: "secret" });
const series = {
  id: 2311,
  name: "Saga",
  year_began: 2012,
  issue_count: 66,
  desc: "<p>An epic space opera.</p>",
  publisher: { id: 9, name: "Image" },
  genres: [{ name: "Science Fiction" }],
  image: "https://static.metron.cloud/media/series/saga.jpg",
};

describe("MetronProvider", () => {
  it("is a clean no-op without the owner's Metron account", async () => {
    const { http, calls } = fake({});
    await expect(
      new MetronProvider(http, { getCredential: async () => null }).fetch({
        domain: "comic",
        title: "Saga",
      })
    ).rejects.toBeInstanceOf(CredentialMissingError);
    expect(calls).toEqual([]);
  });

  it("searches by title and year, picks the exact match, maps the series detail", async () => {
    const { http, calls } = fake({
      "/series/?": {
        results: [
          { id: 1, series: "Saga of the Swamp Thing", year_began: 1982 },
          { id: 2311, series: "Saga", year_began: 2012 },
        ],
      },
      "/series/2311/": series,
    });
    const result = await new MetronProvider(http, { getCredential: credential }).fetch({
      domain: "comic",
      title: "Saga",
      year: 2012,
    });
    expect(calls[0]!.url).toBe("https://metron.cloud/api/series/?name=Saga&year_began=2012");
    expect(calls[0]!.auth).toBe(`Basic ${Buffer.from("reader:secret").toString("base64")}`);
    expect(calls[1]!.url).toBe("https://metron.cloud/api/series/2311/");
    expect(result.fields).toEqual({
      title: "Saga",
      overview: "An epic space opera.",
      year: 2012,
      issueCount: 66,
      publisher: "Image",
      genres: ["Science Fiction"],
      cover: "https://static.metron.cloud/media/series/saga.jpg",
    });
    expect(result.aliases).toEqual([{ namespace: "metron-series", value: "2311" }]);
    expect(result.confidence).toBe(0.6);
  });

  it("uses a stored series id directly and reports no results as no-match", async () => {
    const byId = fake({ "/series/2311/": series });
    const result = await new MetronProvider(byId.http, { getCredential: credential }).fetch({
      domain: "comic",
      aliasValue: "2311",
    });
    expect(byId.calls.map((call) => call.url)).toEqual(["https://metron.cloud/api/series/2311/"]);
    expect(result.confidence).toBe(0.85);
    const empty = fake({ "/series/?": { results: [] } });
    await expect(
      new MetronProvider(empty.http, { getCredential: credential }).fetch({
        domain: "comic",
        title: "Nothing",
      })
    ).rejects.toBeInstanceOf(MetadataNoMatchError);
  });
});
