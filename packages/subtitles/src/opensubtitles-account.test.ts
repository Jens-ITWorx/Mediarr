import { describe, expect, it } from "vitest";
import { HttpRequestError, type HttpRequester, type SafeRequestOptions, type SafeResponse } from "@mediarr/networking";
import {
  OPENSUBTITLES_DEFAULT_BASE_URL,
  OpenSubtitlesAdapter,
  OpenSubtitlesLoginError,
  OpenSubtitlesQuotaError,
  OpenSubtitlesSessions,
  openSubtitlesSessionBase,
} from "./opensubtitles.js";

// Audit 2026-12-24, finding 2: OpenSubtitles never logged in, so every download counted against the
// small anonymous quota and a VIP account's own host was never used.

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

function response(url: string, body: unknown, statusCode = 200): SafeResponse {
  const buffer = Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
  return {
    statusCode, headers: { "content-type": "application/json" }, body: buffer, url,
    text: () => buffer.toString("utf8"), json: () => JSON.parse(buffer.toString("utf8")) as unknown,
  };
}

function httpError(url: string, status: number, body = ""): HttpRequestError {
  const error = new HttpRequestError(`HTTP ${status}`, url, status);
  if (body) Object.defineProperty(error, "bodyExcerpt", { value: body, enumerable: false });
  return error;
}

function fakeHttp(handler: (call: Call, calls: Call[]) => SafeResponse) {
  const calls: Call[] = [];
  const http: HttpRequester = {
    request: async (rawUrl: string | URL, options: SafeRequestOptions = {}) => {
      const call = {
        url: String(rawUrl), method: options.method ?? "GET", headers: { ...(options.headers ?? {}) },
        body: typeof options.body === "string" ? options.body : null,
      };
      calls.push(call);
      return handler(call, calls);
    },
  };
  return { http, calls };
}

const jwt = (exp: number) =>
  `h.${Buffer.from(JSON.stringify({ exp: Math.floor(exp / 1000) })).toString("base64url")}.s`;
const account = { username: "viewer", password: "s3cret" };
const searchQuery = { mediaTitle: "Show", languages: ["en"] };

describe("OpenSubtitles account login", () => {
  it("logs in once, reuses the token and the account's own host, and sends the token on search and download", async () => {
    const now = Date.parse("2026-12-24T12:00:00Z");
    const token = jwt(now + 24 * 60 * 60 * 1000);
    const { http, calls } = fakeHttp((call) => {
      if (call.url.endsWith("/login")) return response(call.url, { token, base_url: "vip-api.opensubtitles.com" });
      if (call.url.includes("/subtitles")) return response(call.url, { data: [] });
      if (call.url.endsWith("/download")) return response(call.url, { link: "https://dl.opensubtitles.com/file/1" });
      return response(call.url, "1\n00:00:01,000 --> 00:00:02,000\nHi\n");
    });
    const sessions = new OpenSubtitlesSessions();
    const make = () => new OpenSubtitlesAdapter(http, { apiKey: "key", account, sessions, now: () => now });
    await make().search(searchQuery);
    // a fresh adapter (the runtime builds one per sweep) reuses the cached login
    await make().search(searchQuery);
    await make().download("1");
    const logins = calls.filter((call) => call.url.endsWith("/login"));
    expect(logins).toHaveLength(1);
    expect(logins[0]).toMatchObject({
      url: `${OPENSUBTITLES_DEFAULT_BASE_URL}/login`,
      method: "POST",
      headers: { "api-key": "key" },
    });
    expect(JSON.parse(logins[0]!.body!)).toEqual(account);
    const api = calls.filter((call) => !call.url.endsWith("/login") && !call.url.includes("dl.opensubtitles.com"));
    expect(api.map((call) => new URL(call.url).host)).toEqual([
      "vip-api.opensubtitles.com", "vip-api.opensubtitles.com", "vip-api.opensubtitles.com",
    ]);
    for (const call of api) expect(call.headers).toMatchObject({ "api-key": "key", authorization: `Bearer ${token}` });
    // the temporary download link never receives the key or the token
    const file = calls.find((call) => call.url.includes("dl.opensubtitles.com"))!;
    expect(file.headers.authorization).toBeUndefined();
    expect(file.headers["api-key"]).toBeUndefined();
  });

  it("logs in again when the token expired or was refused, and retries the call once", async () => {
    let now = Date.parse("2026-12-24T12:00:00Z");
    let issued = 0;
    let refuseNext = false;
    const { http, calls } = fakeHttp((call) => {
      if (call.url.endsWith("/login")) {
        issued++;
        return response(call.url, { token: `token-${issued}`, base_url: "api.opensubtitles.com" });
      }
      if (refuseNext) {
        refuseNext = false;
        throw httpError(call.url, 401);
      }
      return response(call.url, { data: [] });
    });
    const sessions = new OpenSubtitlesSessions();
    const adapter = new OpenSubtitlesAdapter(http, { apiKey: "key", account, sessions, now: () => now });
    await adapter.search(searchQuery);
    // a token without an exp claim lives at most a day
    now += 24 * 60 * 60 * 1000;
    await adapter.search(searchQuery);
    expect(issued).toBe(2);
    refuseNext = true;
    await adapter.search(searchQuery);
    expect(issued).toBe(3);
    const searches = calls.filter((call) => call.url.includes("/subtitles"));
    expect(searches.at(-1)!.headers.authorization).toBe("Bearer token-3");
  });

  it("turns a refused login into a clear error and works without an account as before", async () => {
    const { http } = fakeHttp((call) => {
      if (call.url.endsWith("/login")) throw httpError(call.url, 401, '{"message":"Error, invalid username/password"}');
      return response(call.url, { data: [] });
    });
    const sessions = new OpenSubtitlesSessions();
    await expect(
      new OpenSubtitlesAdapter(http, { apiKey: "key", account, sessions }).search(searchQuery)
    ).rejects.toBeInstanceOf(OpenSubtitlesLoginError);
    const anonymous = fakeHttp((call) => response(call.url, { data: [] }));
    await new OpenSubtitlesAdapter(anonymous.http, { apiKey: "key", account: null, sessions }).search(searchQuery);
    expect(anonymous.calls).toHaveLength(1);
    expect(anonymous.calls[0]!.url.startsWith(`${OPENSUBTITLES_DEFAULT_BASE_URL}/subtitles`)).toBe(true);
    expect(anonymous.calls[0]!.headers.authorization).toBeUndefined();
  });

  it("reports an exhausted download quota (HTTP 406) with its reset time", async () => {
    const { http } = fakeHttp((call) => {
      if (call.url.endsWith("/download"))
        throw httpError(call.url, 406, JSON.stringify({
          message: "You have downloaded your allowed 20 subtitles for 24h.",
          reset_time_utc: "2026-12-25T03:00:00.000Z",
        }));
      return response(call.url, { data: [] });
    });
    const error = await new OpenSubtitlesAdapter(http, { apiKey: "key", sessions: new OpenSubtitlesSessions() })
      .download("1")
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OpenSubtitlesQuotaError);
    expect(error).toMatchObject({ code: "OPENSUBTITLES_QUOTA_EXCEEDED", resetsAt: "2026-12-25T03:00:00.000Z" });
    expect((error as Error).message).toContain("2026-12-25T03:00:00.000Z");
    expect((error as Error).message).toContain("username and password");
  });

  it("only follows a login's base URL to OpenSubtitles' own HTTPS hosts", () => {
    expect(openSubtitlesSessionBase("vip-api.opensubtitles.com")).toBe("https://vip-api.opensubtitles.com/api/v1");
    expect(openSubtitlesSessionBase("https://api.opensubtitles.com")).toBe("https://api.opensubtitles.com/api/v1");
    for (const hostile of [
      "evil.example", "http://vip-api.opensubtitles.com", "opensubtitles.com.evil.example",
      "https://user:pw@api.opensubtitles.com", "api.opensubtitles.com:8443", "", null, 42,
    ])
      expect(openSubtitlesSessionBase(hostile)).toBe(OPENSUBTITLES_DEFAULT_BASE_URL);
  });
});
