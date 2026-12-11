import { afterEach, expect, it, vi } from "vitest";
import { HttpRequestError, type HttpRequester } from "@mediarr/networking";
import { ProviderGovernor } from "../governance.js";
import { MusicBrainzProvider } from "./musicbrainz.js";

const group = "11111111-1111-4111-8111-111111111111";
const release = "22222222-2222-4222-8222-222222222222";
afterEach(() => vi.useRealTimers());

function rateLimited(status: number, retryAfter: string | readonly string[] | null = "2") {
  const error = new HttpRequestError(
    "rate limited",
    "https://musicbrainz.org/ws/2/release",
    status
  );
  if (retryAfter !== null)
    error.headers = {
      "retry-after": typeof retryAfter === "string" ? retryAfter : [...retryAfter],
    };
  return error;
}

function fixture() {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-11T12:00:00Z"));
  const governor = new ProviderGovernor();
  governor.setPolicy("musicbrainz", {
    minIntervalMs: 1000,
    foregroundPerMinute: 60,
    backgroundPerMinute: 30,
  });
  const request = vi.fn<HttpRequester["request"]>(async (url, opts) => {
    opts?.signal?.throwIfAborted();
    const body = new URL(String(url)).pathname.endsWith("/release")
      ? { releases: [{ id: release, title: "Album" }] }
      : {
          id: release,
          "release-group": { id: group },
          media: [{ position: 1, "track-count": 1, tracks: [{ position: 1, title: "First" }] }],
        };
    return {
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify(body)),
      url: String(url),
      text: () => JSON.stringify(body),
      json: () => body,
    };
  });
  return { governor, request, provider: new MusicBrainzProvider({ request }) };
}

it("paces both HTTP requests, not the compound track-resolution operation", async () => {
  const { provider, request, governor } = fixture();
  const task = provider.tracksForReleaseGroup(group, undefined, governor);
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(999);
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect((await task)!.tracks).toHaveLength(1);
  expect(request).toHaveBeenCalledTimes(2);
  expect(governor.stats("musicbrainz").backgroundLastMinute).toBe(2);
});

it("allows foreground work between automatic list and detail requests", async () => {
  const { provider, request, governor } = fixture();
  const task = provider.tracksForReleaseGroup(group, undefined, governor);
  await vi.advanceTimersByTimeAsync(0);
  let requestsAtForeground = -1;
  const foreground = governor.schedule("musicbrainz", "foreground", async () => {
    requestsAtForeground = request.mock.calls.length;
  });
  await vi.advanceTimersByTimeAsync(1000);
  await foreground;
  expect(requestsAtForeground).toBe(1);
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1000);
  await task;
  expect(request).toHaveBeenCalledTimes(2);
});

it("cancels the queued detail without another HTTP request", async () => {
  const { provider, request, governor } = fixture();
  const controller = new AbortController();
  const task = provider.tracksForReleaseGroup(group, controller.signal, governor);
  const rejected = expect(task).rejects.toThrow("cancelled between requests");
  await vi.advanceTimersByTimeAsync(0);
  controller.abort(new Error("cancelled between requests"));
  await rejected;
  await vi.advanceTimersByTimeAsync(1000);
  expect(request).toHaveBeenCalledTimes(1);
  expect(governor.stats("musicbrainz").queued).toBe(0);
});

it.each([429, 503])(
  "propagates HTTP %i Retry-After from automatic catalog detail",
  async (status) => {
    const { provider, request, governor } = fixture();
    const first = provider.tracksForReleaseGroup(group, undefined, governor);
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(1);
    request.mockRejectedValueOnce(rateLimited(status));
    const firstRejected = expect(first).rejects.toMatchObject({
      provider: "musicbrainz",
      retryAfterMs: 2000,
      statusCode: status,
    });
    await vi.advanceTimersByTimeAsync(1000);
    await firstRejected;
    expect(governor.stats("musicbrainz").backoffMs).toBe(2000);
    const next = provider.tracksForReleaseGroup(group, undefined, governor);
    await vi.advanceTimersByTimeAsync(1999);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1000);
    await next;
    expect(request).toHaveBeenCalledTimes(4);
  }
);

it.each([429, 503])(
  "maps a MusicBrainz fetch HTTP %i into the existing governor contract",
  async (status) => {
    const { provider, request, governor } = fixture();
    request.mockRejectedValueOnce(rateLimited(status));
    await expect(
      governor.schedule("musicbrainz", "foreground", () =>
        provider.fetch({ domain: "music", aliasValue: group })
      )
    ).rejects.toMatchObject({ provider: "musicbrainz", retryAfterMs: 2000, statusCode: status });
    expect(governor.stats("musicbrainz").backoffMs).toBe(2000);
  }
);

it.each([
  ["IMF-fixdate", "Sun, 11 Oct 2026 12:00:06 GMT"],
  ["RFC 850 date", "Sunday, 11-Oct-26 12:00:06 GMT"],
  ["asctime date", "Sun Oct 11 12:00:06 2026"],
] as const)("parses the RFC 9110 %s form as an absolute UTC deadline", async (_format, header) => {
  const { provider, request, governor } = fixture();
  request.mockRejectedValueOnce(rateLimited(503, header));
  await expect(
    governor.schedule("musicbrainz", "foreground", () =>
      provider.fetch({ domain: "music", aliasValue: group })
    )
  ).rejects.toMatchObject({ provider: "musicbrainz", retryAfterMs: 6000, statusCode: 503 });
  expect(governor.stats("musicbrainz").backoffMs).toBe(6000);

  request.mockRejectedValueOnce(new Error("deadline reached"));
  const queued = governor.schedule("musicbrainz", "foreground", () =>
    provider.fetch({ domain: "music", aliasValue: group })
  );
  const queuedRejected = expect(queued).rejects.toThrow("deadline reached");
  await vi.advanceTimersByTimeAsync(5999);
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await queuedRejected;
  expect(request).toHaveBeenCalledTimes(2);
});

it("applies the RFC 850 50-year rule to two-digit years", async () => {
  const { provider, request, governor } = fixture();
  request.mockRejectedValueOnce(rateLimited(429, "Saturday, 01-Jan-77 00:00:00 GMT"));
  await expect(
    governor.schedule("musicbrainz", "foreground", () =>
      provider.fetch({ domain: "music", aliasValue: group })
    )
  ).rejects.toMatchObject({ provider: "musicbrainz", retryAfterMs: 0, statusCode: 429 });
  expect(governor.stats("musicbrainz").backoffMs).toBe(0);
});

it.each([
  ["missing", null],
  ["array header", ["2"]],
  ["ambiguous duplicate header", ["2", "6"]],
  ["empty", ""],
  ["OWS only", " \t "],
  ["negative", "-1"],
  ["fractional", "1.5"],
  ["exponent", "1e3"],
  ["ISO date", "2026-10-11T12:00:10Z"],
  ["invalid calendar date", "Tue, 31 Feb 2026 12:00:00 GMT"],
  ["mismatched weekday", "Mon, 11 Oct 2026 12:00:00 GMT"],
  ["control characters", "0\r\nX-Injected: yes"],
  ["overlong header", "9".repeat(129)],
] as const)("uses the 1000ms fallback for %s Retry-After", async (_case, header) => {
  const { provider, request, governor } = fixture();
  request.mockRejectedValueOnce(rateLimited(429, header));
  await expect(
    governor.schedule("musicbrainz", "foreground", () =>
      provider.fetch({ domain: "music", aliasValue: group })
    )
  ).rejects.toMatchObject({ provider: "musicbrainz", retryAfterMs: 1000, statusCode: 429 });
  expect(governor.stats("musicbrainz").backoffMs).toBe(1000);
});

it("trims only valid optional whitespace around delay-seconds", async () => {
  const { provider, request, governor } = fixture();
  request.mockRejectedValueOnce(rateLimited(503, "\t2 \t"));
  await expect(
    governor.schedule("musicbrainz", "foreground", () =>
      provider.fetch({ domain: "music", aliasValue: group })
    )
  ).rejects.toMatchObject({ provider: "musicbrainz", retryAfterMs: 2000, statusCode: 503 });
});

it("passes large finite delays to the existing five-minute governor cap", async () => {
  const { provider, request, governor } = fixture();
  request.mockRejectedValueOnce(rateLimited(429, "3600"));
  await expect(
    governor.schedule("musicbrainz", "foreground", () =>
      provider.fetch({ domain: "music", aliasValue: group })
    )
  ).rejects.toMatchObject({ provider: "musicbrainz", retryAfterMs: 3_600_000, statusCode: 429 });
  expect(governor.stats("musicbrainz").backoffMs).toBe(300_000);

  request.mockRejectedValueOnce(new Error("cap deadline reached"));
  const queued = governor.schedule("musicbrainz", "foreground", () =>
    provider.fetch({ domain: "music", aliasValue: group })
  );
  const queuedRejected = expect(queued).rejects.toThrow("cap deadline reached");
  await vi.advanceTimersByTimeAsync(299_999);
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await queuedRejected;
  expect(request).toHaveBeenCalledTimes(2);
});

it.each([429, 503])("honors absolute Retry-After on automatic HTTP %i detail", async (status) => {
  const { provider, request, governor } = fixture();
  const first = provider.tracksForReleaseGroup(group, undefined, governor);
  await vi.advanceTimersByTimeAsync(0);
  request.mockRejectedValueOnce(rateLimited(status, "Sun, 11 Oct 2026 12:00:07 GMT"));
  const rejected = expect(first).rejects.toMatchObject({ retryAfterMs: 6000, statusCode: status });
  await vi.advanceTimersByTimeAsync(1000);
  await rejected;
  const next = provider.tracksForReleaseGroup(group, undefined, governor);
  await vi.advanceTimersByTimeAsync(5999);
  expect(request).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(request).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1000);
  await next;
  expect(request).toHaveBeenCalledTimes(4);
});

it("keeps minimum spacing after a past HTTP deadline", async () => {
  const { provider, request, governor } = fixture();
  request.mockRejectedValueOnce(rateLimited(429, "Sun, 11 Oct 2026 11:59:59 GMT"));
  await expect(
    governor.schedule("musicbrainz", "foreground", () =>
      provider.fetch({ domain: "music", aliasValue: group })
    )
  ).rejects.toMatchObject({ retryAfterMs: 0 });
  request.mockRejectedValueOnce(new Error("minimum interval reached"));
  const next = governor.schedule("musicbrainz", "foreground", () =>
    provider.fetch({ domain: "music", aliasValue: group })
  );
  const rejected = expect(next).rejects.toThrow("minimum interval reached");
  await vi.advanceTimersByTimeAsync(999);
  expect(request).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await rejected;
  expect(request).toHaveBeenCalledTimes(2);
});

it("cancels an automatic list waiting behind a dated backoff without HTTP", async () => {
  const { provider, request, governor } = fixture();
  request.mockRejectedValueOnce(rateLimited(503, "Sun, 11 Oct 2026 12:00:06 GMT"));
  await expect(
    governor.schedule("musicbrainz", "foreground", () =>
      provider.fetch({ domain: "music", aliasValue: group })
    )
  ).rejects.toMatchObject({ retryAfterMs: 6000 });
  const controller = new AbortController();
  const next = provider.tracksForReleaseGroup(group, controller.signal, governor);
  const rejected = expect(next).rejects.toThrow("cancelled during backoff");
  await vi.advanceTimersByTimeAsync(1000);
  controller.abort(new Error("cancelled during backoff"));
  await rejected;
  await vi.advanceTimersByTimeAsync(6000);
  expect(request).toHaveBeenCalledTimes(1);
  expect(governor.stats("musicbrainz").queued).toBe(0);
});
