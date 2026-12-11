import { expect, it } from "vitest";
import { permissiveBroker } from "@mediarr/effects/testing";
import type { SafeResponse } from "@mediarr/networking";
import { TraktWatchlistClient, type TraktWatchlistSession } from "./trakt-watchlist.js";

const accountUuid = "0123456789abcdef0123456789abcdef";
function fixture() {
  let current = true;
  const calls: { path: string; method: string; body: string | undefined }[] = [];
  const answers = new Map<string, { status?: number; url?: string; value: unknown; headers?: SafeResponse["headers"] }>();
  answers.set("/users/settings", { value: { user: { ids: { uuid: accountUuid } } } });
  const session: TraktWatchlistSession = {
    linkRevision: "revision", current: async () => current, commit: async (write) => write(),
    request: async (path, options) => {
      calls.push({ path, method: options?.method ?? "GET", body: typeof options?.body === "string" ? options.body : undefined });
      expect(options?.redirect).toBe("manual");
      const answer = answers.get(path);
      if (!answer) throw new Error("Unexpected request");
      return { statusCode: answer.status ?? 200, headers: answer.headers ?? {}, url: answer.url ?? `https://api.trakt.tv${path}`,
        body: Buffer.from(JSON.stringify(answer.value)), json: () => answer.value, text: () => JSON.stringify(answer.value) };
    },
  };
  return { client: new TraktWatchlistClient(session), calls, answers, revoke: () => { current = false; } };
}
const path = "/sync/watchlist/movies/added/asc?page=1&limit=100";
const headers = { "x-pagination-page": "1", "x-pagination-limit": "100", "x-pagination-page-count": "1", "x-pagination-item-count": "2" };
it("keeps exact native IDs and unresolved TMDB evidence without guessing from the title", async () => {
  const f = fixture();
  f.answers.set(path, { headers, value: [
    { type: "movie", movie: { title: "Same title", year: 2026, ids: { trakt: 10, tmdb: 20 } } },
    { type: "movie", movie: { title: "Same title", year: 2026, ids: { trakt: 11, tmdb: null } } },
  ] });
  expect(await f.client.account()).toEqual({ accountUuid, linkRevision: "revision" });
  expect((await f.client.page("movie")).items.map((row) => [row.traktId, row.tmdbId])).toEqual([[10, 20], [11, null]]);
  f.answers.set(path, { headers, value: [{ type: "movie", movie: { title: "Incomplete", ids: { trakt: 10, tmdb: 20 } } }] });
  await expect(f.client.page("movie")).rejects.toThrow("evidence");
  f.answers.set("/users/settings", { status: 307, url: "https://other.example/settings", value: { user: { ids: { uuid: accountUuid } } } });
  await expect(f.client.account()).rejects.toThrow("evidence");
});
it("requires fresh mutation authority and verifies the exact one-item native acknowledgement", async () => {
  const f = fixture();
  const counts = (movies: number) => ({ movies, shows: 0, seasons: 0, episodes: 0 });
  f.answers.set("/sync/watchlist", { status: 201, value: { added: counts(1), existing: counts(0), not_found: {} } });
  const grant = () => permissiveBroker().require("EXTERNAL_MUTATION", "trakt.watchlist-publish");
  await expect(f.client.add({ kind: "movie", tmdbId: 20, accountUuid }, grant)).resolves.toEqual({ added: true });
  expect(f.calls.filter((call) => call.method === "POST")).toEqual([
    { path: "/sync/watchlist", method: "POST", body: '{"movies":[{"ids":{"tmdb":20}}]}' },
  ]);
  f.answers.set("/sync/watchlist", { status: 201, value: { added: counts(0), existing: counts(0), not_found: { movies: [{ ids: { tmdb: 20 } }] } } });
  await expect(f.client.add({ kind: "movie", tmdbId: 20, accountUuid }, grant)).rejects.toThrow("evidence");
  const before = f.calls.length;
  await expect(f.client.add({ kind: "movie", tmdbId: 20, accountUuid },
    () => permissiveBroker().require("EXTERNAL_READ", "trakt.watchlist-publish"))).rejects.toThrow("before transport");
  expect(f.calls.slice(before).some((call) => call.method === "POST")).toBe(false);
});
it("refuses a revoked account before mutation even when the same title was seen previously", async () => {
  const f = fixture();
  await expect(f.client.add({ kind: "series", tmdbId: 42, accountUuid }, async () => {
    f.revoke(); return permissiveBroker().require("EXTERNAL_MUTATION", "trakt.watchlist-publish");
  })).rejects.toThrow("before transport");
  expect(f.calls.some((call) => call.method === "POST")).toBe(false);
});
