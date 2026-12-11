import { describe, expect, it } from "vitest";
import { HttpRequestError, type HttpRequester, type SafeRequestOptions, type SafeResponse } from "@mediarr/networking";
import { StashDbClient, StashDbError, stashSceneDate } from "./stashdb.js";

const KEY = "fixture-key";

function respond(statusCode: number, body: unknown): SafeResponse {
  const buffer = Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  return {
    statusCode,
    headers: {},
    body: buffer,
    url: "https://stashdb.org/graphql",
    text: () => buffer.toString("utf8"),
    json: () => JSON.parse(buffer.toString("utf8")) as unknown,
  };
}

function fake(answer: (request: { body: { query: string; variables: Record<string, unknown> }; options: SafeRequestOptions }) => SafeResponse) {
  const calls: { headers: Record<string, string>; body: { query: string; variables: Record<string, unknown> } }[] = [];
  const http: HttpRequester = {
    async request(_url, options = {}) {
      const body = JSON.parse(String(options.body)) as { query: string; variables: Record<string, unknown> };
      calls.push({ headers: options.headers as Record<string, string>, body });
      return answer({ body, options });
    },
  };
  return { http, calls };
}

const scene = {
  id: "s1",
  title: "Pool Party",
  release_date: "2024-01-15",
  duration: 1800,
  code: null,
  studio: { id: "st1", name: "Canary Studio", parent: { id: "n1", name: "Canary Network" } },
  images: [{ url: "https://cdn.example/s1.jpg" }],
  performers: [{ as: null, performer: { id: "p1", name: "Jane Doe", aliases: ["JD"] } }],
};

describe("StashDB client (TODO 258)", () => {
  it("sends the key only as the ApiKey header and parses scenes", async () => {
    const { http, calls } = fake(() => respond(200, { data: { searchScenes: { scenes: [scene] } } }));
    const client = new StashDbClient(http, async () => KEY);
    const found = await client.searchScenes("pool party");
    expect(found[0]).toMatchObject({ id: "s1", studio: { name: "Canary Studio" } });
    expect(stashSceneDate(found[0]!)).toBe("2024-01-15");
    expect(calls[0]!.headers.ApiKey).toBe(KEY);
    expect(JSON.stringify(calls[0]!.body)).not.toContain(KEY);
    expect(calls[0]!.body.variables).toEqual({ term: "pool party", limit: 25 });
  });

  it("lists a studio's scenes newest first for monitoring", async () => {
    const { http, calls } = fake(() => respond(200, { data: { queryScenes: { count: 1, scenes: [scene] } } }));
    const result = await new StashDbClient(http, async () => KEY).scenesOf({ studioId: "st1" }, 2);
    expect(result.count).toBe(1);
    expect(calls[0]!.body.variables.input).toMatchObject({
      sort: "DATE",
      direction: "DESC",
      page: 2,
      studios: { value: ["st1"], modifier: "INCLUDES" },
    });
  });

  it("never leaks the key or the query text in errors", async () => {
    const cases: [() => SafeResponse | never, StashDbError["kind"]][] = [
      [() => respond(401, "nope"), "unauthorized"],
      [() => respond(200, { errors: [{ message: `bad term "pool party" for key ${KEY}` }] }), "invalid_response"],
      [() => respond(200, { errors: [{ message: "Not authorized" }] }), "unauthorized"],
      [() => respond(200, "not json"), "invalid_response"],
      [() => respond(200, { data: { searchScenes: { scenes: [{ nope: 1 }] } } }), "invalid_response"],
      [
        () => {
          throw Object.assign(new HttpRequestError(`HTTP 429 for ${KEY}`, "https://stashdb.org/graphql"), {
            statusCode: 429,
            retryAfter: 30,
          });
        },
        "rate_limited",
      ],
    ];
    for (const [answer, kind] of cases) {
      const client = new StashDbClient(fake(answer).http, async () => KEY);
      const error = (await client.searchScenes("pool party").catch((e: unknown) => e)) as StashDbError;
      expect(error).toBeInstanceOf(StashDbError);
      expect(error.kind).toBe(kind);
      expect(error.message).not.toContain(KEY);
      expect(error.message).not.toContain("pool party");
    }
  });

  it("refuses without a configured key and makes no request", async () => {
    const { http, calls } = fake(() => respond(200, {}));
    const error = (await new StashDbClient(http, async () => null).testKey().catch((e: unknown) => e)) as StashDbError;
    expect(error.kind).toBe("not_configured");
    expect(calls).toHaveLength(0);
  });
});
