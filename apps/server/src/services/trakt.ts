import { nowIso, type Db } from "@mediarr/database";
import { createHash, randomUUID } from "node:crypto";
import { HttpRequestError, type HttpRequester } from "@mediarr/networking";
import { TraktWatchlistClient, TraktWatchlistNotSentError, type TraktWatchlistSession } from "@mediarr/integrations";
import { assertCapability } from "@mediarr/effects";

/**
 * FE092 + FE094 (owner decision 2026-11-11): link the operator's own Trakt account, read its watch
 * history as watched state (presentation only, like media-server play states) and, when switched on,
 * report the collection to Trakt. Reporting writes to an external service, so it runs only behind
 * an EXTERNAL_MUTATION grant (Observe refuses it). The account tokens live sealed in the provider
 * credential store and never reach the browser.
 */
export const TRAKT_API = "https://api.trakt.tv";
export const TRAKT_REPORT_SETTING = "trakt.reportCollection";

export interface TraktCredentials {
  resolve(provider: string, key: string, transaction?: Db): Promise<string | null>;
  set(provider: string, secrets: Record<string, string>): Promise<void>;
}

const KEYS = {
  clientId: "TRAKT_CLIENT_ID",
  clientSecret: "TRAKT_CLIENT_SECRET",
  access: "TRAKT_ACCESS_TOKEN",
  refresh: "TRAKT_REFRESH_TOKEN",
  expires: "TRAKT_TOKEN_EXPIRES_AT",
  state: "TRAKT_LINK_STATE",
  revision: "TRAKT_LINK_REVISION",
} as const;

type TraktAuth = { clientId: string; accessToken: string };
interface AccountState {
  epoch: number;
  writes: Promise<void>;
  refresh?: { epoch: number; promise: Promise<TraktAuth | null> };
}
const accounts = new WeakMap<TraktCredentials, AccountState>();
const authEpochs = new WeakMap<TraktAuth, number>();
function account(credentials: TraktCredentials): AccountState {
  let state = accounts.get(credentials);
  if (!state) { state = { epoch: 0, writes: Promise.resolve() }; accounts.set(credentials, state); }
  return state;
}
async function mutateAccount<T>(state: AccountState, write: () => Promise<T>): Promise<T> {
  const previous = state.writes;
  let release!: () => void;
  state.writes = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try { return await write(); } finally { release(); }
}
const unlinked = (state: string | null) => state === "unlinked" || state === "relink_required";
const clearedTokens = (state: "unlinked" | "relink_required") => ({
  [KEYS.access]: "", [KEYS.refresh]: "", [KEYS.expires]: "", [KEYS.state]: state,
});

/** Persisted, non-secret account state; usable by Attention without exposing tokens. */
export async function traktRelinkRequired(credentials: TraktCredentials): Promise<boolean> {
  return await credentials.resolve("trakt", KEYS.state) === "relink_required";
}

function headers(clientId: string, accessToken?: string): Record<string, string> {
  return {
    accept: "application/json",
    "content-type": "application/json",
    "trakt-api-version": "2",
    "trakt-api-key": clientId,
    ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
  };
}

export interface TraktDeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  expiresInSeconds: number;
  intervalSeconds: number;
}

export async function startTraktDeviceCode(http: HttpRequester, clientId: string): Promise<TraktDeviceCode> {
  const res = await http.request(`${TRAKT_API}/oauth/device/code`, {
    method: "POST",
    headers: headers(clientId),
    body: JSON.stringify({ client_id: clientId }),
    timeoutMs: 10_000,
    maxResponseBytes: 64 * 1024,
  });
  const body = res.json() as Record<string, unknown>;
  if (
    typeof body.device_code !== "string" ||
    typeof body.user_code !== "string" ||
    typeof body.verification_url !== "string" ||
    !/^https:\/\/trakt\.tv\//.test(body.verification_url)
  )
    throw new Error("Trakt returned an unexpected device code");
  return {
    deviceCode: body.device_code,
    userCode: body.user_code.slice(0, 32),
    verificationUrl: body.verification_url,
    expiresInSeconds: typeof body.expires_in === "number" ? body.expires_in : 600,
    intervalSeconds: typeof body.interval === "number" ? body.interval : 5,
  };
}

interface TokenBody {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  created_at?: unknown;
}

function tokenSecrets(body: TokenBody): Record<string, string> | null {
  if (typeof body.access_token !== "string" || !body.access_token || typeof body.refresh_token !== "string" || !body.refresh_token) return null;
  const created = typeof body.created_at === "number" ? body.created_at * 1000 : Date.now();
  const expires = typeof body.expires_in === "number" ? created + body.expires_in * 1000 : Date.now() + 86_400_000;
  return {
    [KEYS.access]: body.access_token,
    [KEYS.refresh]: body.refresh_token,
    [KEYS.expires]: new Date(expires).toISOString(),
  };
}

/** One poll of the device code: linked (tokens stored), still pending, or finished without a link. */
export async function pollTraktDeviceCode(
  http: HttpRequester,
  credentials: TraktCredentials,
  deviceCode: string,
  beforeLinkedCommit?: () => Promise<void>
): Promise<"linked" | "pending" | "expired" | "denied"> {
  const state = account(credentials);
  const epoch = state.epoch;
  const clientId = await credentials.resolve("trakt", KEYS.clientId);
  const clientSecret = await credentials.resolve("trakt", KEYS.clientSecret);
  if (!clientId || !clientSecret) throw new Error("Trakt needs your client id and client secret");
  let res;
  try {
    res = await http.request(`${TRAKT_API}/oauth/device/token`, {
      method: "POST",
      headers: headers(clientId),
      body: JSON.stringify({ code: deviceCode, client_id: clientId, client_secret: clientSecret }),
      timeoutMs: 10_000,
      maxResponseBytes: 64 * 1024,
    });
  } catch (error) {
    const status = (error as { statusCode?: number }).statusCode;
    if (status === 400 || status === 429) return "pending";
    if (status === 404 || status === 409 || status === 410) return "expired";
    if (status === 418) return "denied";
    throw error;
  }
  if (res.statusCode === 400 || res.statusCode === 429) return "pending";
  if (res.statusCode === 410 || res.statusCode === 404 || res.statusCode === 409) return "expired";
  if (res.statusCode === 418) return "denied";
  const secrets = tokenSecrets(res.json() as TokenBody);
  if (!secrets) return "pending";
  return mutateAccount(state, async () => {
    if (state.epoch !== epoch) return "denied" as const;
    await beforeLinkedCommit?.();
    if (state.epoch !== epoch) return "denied" as const;
    const committedEpoch = ++state.epoch;
    await credentials.set("trakt", { ...secrets, [KEYS.state]: "linked", [KEYS.revision]: randomUUID() });
    return state.epoch === committedEpoch ? "linked" as const : "denied" as const;
  });
}

/** The account's access token, refreshed when it is about to expire; null when no account is linked. */
export function traktAccessToken(
  http: HttpRequester,
  credentials: TraktCredentials,
  now = Date.now()
): Promise<TraktAuth | null> {
  const state = account(credentials);
  if (state.refresh?.epoch === state.epoch) return state.refresh.promise;
  const epoch = state.epoch;
  const promise = resolveAccessToken(http, credentials, state, epoch, now).then((auth) => {
    if (state.epoch !== epoch) return null;
    if (auth) authEpochs.set(auth, epoch);
    return auth;
  }).finally(() => { if (state.refresh?.promise === promise) delete state.refresh; });
  state.refresh = { epoch, promise };
  return promise;
}

async function resolveAccessToken(http: HttpRequester, credentials: TraktCredentials, state: AccountState,
  epoch: number, now: number): Promise<TraktAuth | null> {
  if (unlinked(await credentials.resolve("trakt", KEYS.state))) return null;
  const clientId = await credentials.resolve("trakt", KEYS.clientId);
  const accessToken = await credentials.resolve("trakt", KEYS.access);
  if (!clientId || !accessToken) return null;
  const expires = Date.parse((await credentials.resolve("trakt", KEYS.expires)) ?? "");
  if (Number.isFinite(expires) && expires - now > 24 * 3_600_000) return { clientId, accessToken };
  const refreshToken = await credentials.resolve("trakt", KEYS.refresh);
  const clientSecret = await credentials.resolve("trakt", KEYS.clientSecret);
  if (!refreshToken || !clientSecret) return { clientId, accessToken };
  let res;
  try { res = await http.request(`${TRAKT_API}/oauth/token`, {
    method: "POST",
    headers: headers(clientId),
    body: JSON.stringify({
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: "urn:ietf:wg:oauth:2.0:oob",
      grant_type: "refresh_token",
    }),
    timeoutMs: 10_000,
    maxResponseBytes: 64 * 1024,
  }); } catch (error) {
    if (!(error instanceof HttpRequestError) || (error.statusCode !== 400 && error.statusCode !== 401)) throw error;
    await mutateAccount(state, async () => {
      if (state.epoch !== epoch || await credentials.resolve("trakt", KEYS.refresh) !== refreshToken ||
          await credentials.resolve("trakt", KEYS.access) !== accessToken) return;
      state.epoch++;
      await credentials.set("trakt", clearedTokens("relink_required"));
    });
    return null;
  }
  const secrets = tokenSecrets(res.json() as TokenBody);
  if (!secrets) throw new Error("Trakt returned invalid refreshed credentials");
  return mutateAccount(state, async () => {
    if (state.epoch !== epoch || await credentials.resolve("trakt", KEYS.refresh) !== refreshToken ||
        await credentials.resolve("trakt", KEYS.access) !== accessToken) return null;
    await credentials.set("trakt", secrets);
    return state.epoch === epoch ? { clientId, accessToken: secrets[KEYS.access]! } : null;
  });
}

export async function unlinkTrakt(credentials: TraktCredentials): Promise<void> {
  const state = account(credentials);
  state.epoch++; // invalidate in-flight network work immediately, before waiting for a small write
  await mutateAccount(state, () => credentials.set("trakt", clearedTokens("unlinked")));
}

async function rejectAccess(credentials: TraktCredentials, auth: TraktAuth, error: unknown): Promise<boolean> {
  if (!(error instanceof HttpRequestError) || error.statusCode !== 401) return false;
  const state = account(credentials);
  await mutateAccount(state, async () => {
    if (authEpochs.get(auth) !== state.epoch || await credentials.resolve("trakt", KEYS.access) !== auth.accessToken) return;
    state.epoch++;
    await credentials.set("trakt", clearedTokens("relink_required"));
  });
  return true;
}

async function currentAuth(credentials: TraktCredentials, auth: TraktAuth, transaction?: Db): Promise<boolean> {
  const state = account(credentials), epoch = authEpochs.get(auth);
  if (epoch !== state.epoch) return false;
  const access = await credentials.resolve("trakt", KEYS.access, transaction);
  const link = await credentials.resolve("trakt", KEYS.state, transaction);
  return epoch === state.epoch && access === auth.accessToken && !unlinked(link);
}

/** FE093: a narrow opaque account session; neither access nor refresh tokens leave this adapter. */
export async function openTraktWatchlistSession(http: HttpRequester, credentials: TraktCredentials): Promise<{
  session: TraktWatchlistSession<Db>; client: TraktWatchlistClient;
} | null> {
  const auth = await traktAccessToken(http, credentials);
  if (!auth) return null;
  const storedLinkRevision = await credentials.resolve("trakt", KEYS.revision) ?? "legacy";
  const linkRevision = createHash("sha256").update(JSON.stringify([storedLinkRevision, auth.clientId])).digest("hex");
  const current = async (transaction?: Db) => await currentAuth(credentials, auth, transaction) &&
    (await credentials.resolve("trakt", KEYS.revision, transaction) ?? "legacy") === storedLinkRevision &&
    await credentials.resolve("trakt", KEYS.clientId, transaction) === auth.clientId && await currentAuth(credentials, auth, transaction);
  if (!await current()) return null;
  const session: TraktWatchlistSession<Db> = {
    linkRevision, current,
    commit: (write) => mutateAccount(account(credentials), async () => {
      if (!await current()) throw new Error("Trakt account changed before watchlist commit");
      const result = await write();
      if (!await current()) throw new Error("Trakt account changed during watchlist commit");
      return result;
    }),
    request: async (path, options = {}, capability) => {
      const method = options.method ?? "GET";
      if (!(method === "GET" && (path === "/users/settings" ||
          /^\/sync\/watchlist\/(movies|shows)\/added\/asc\?page=\d{1,2}&limit=100$/.test(path)) ||
          method === "POST" && path === "/sync/watchlist")) throw new Error("Unsupported Trakt watchlist request");
      options.signal?.throwIfAborted();
      if (!await current()) {
        if (method === "POST") throw new TraktWatchlistNotSentError();
        throw new Error("Trakt account changed before watchlist read");
      }
      if (method === "POST") {
        try { assertCapability(capability, "EXTERNAL_MUTATION", "trakt.watchlist-publish"); }
        catch { throw new TraktWatchlistNotSentError(); }
      }
      try {
        return await http.request(`${TRAKT_API}${path}`, { ...options, redirect: "manual",
          headers: headers(auth.clientId, auth.accessToken) });
      } catch (error) {
        await rejectAccess(credentials, auth, error);
        throw error;
      }
    },
  };
  return { session, client: new TraktWatchlistClient(session) };
}

interface WatchedMovie {
  last_watched_at?: unknown;
  plays?: unknown;
  movie?: { ids?: { tmdb?: unknown } };
}
interface WatchedShow {
  show?: { ids?: { tvdb?: unknown } };
  seasons?: { number?: unknown; episodes?: { number?: unknown; last_watched_at?: unknown; plays?: unknown }[] }[];
}

const watchedAt = (value: unknown): string | null =>
  typeof value === "string" && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const playCount = (value: unknown): number => (typeof value === "number" && value > 0 ? Math.min(value, 100_000) : 1);

/**
 * Read the account's watched movies and episodes and store them per Mediarr identity (matched by
 * TMDB id for movies, TVDB id plus season/episode numbers for episodes). The table is replaced as
 * a whole, so something unwatched on Trakt stops counting here.
 */
export async function syncTraktWatched(
  db: Db,
  http: HttpRequester,
  credentials: TraktCredentials
): Promise<{ linked: boolean; movies: number; episodes: number }> {
  const auth = await traktAccessToken(http, credentials);
  if (!auth) return { linked: false, movies: 0, episodes: 0 };
  const get = async (path: string) =>
    (
      await http.request(`${TRAKT_API}${path}`, {
        headers: headers(auth.clientId, auth.accessToken),
        timeoutMs: 30_000,
        maxResponseBytes: 32 * 1024 * 1024,
      })
    ).json();
  let movies: WatchedMovie[], shows: WatchedShow[];
  try {
    movies = (await get("/sync/watched/movies")) as WatchedMovie[];
    shows = (await get("/sync/watched/shows")) as WatchedShow[];
  } catch (error) {
    if (await rejectAccess(credentials, auth, error)) return { linked: false, movies: 0, episodes: 0 };
    throw error;
  }
  const rows: { identity_id: string; kind: "movie" | "episode"; last_watched_at: string | null; plays: number; synced_at: string }[] = [];
  const syncedAt = nowIso();

  const tmdbIds = new Map<string, WatchedMovie>();
  for (const entry of Array.isArray(movies) ? movies : []) {
    const tmdb = entry?.movie?.ids?.tmdb;
    if (typeof tmdb === "number") tmdbIds.set(String(tmdb), entry);
  }
  const tmdbKeys = [...tmdbIds.keys()];
  for (let i = 0; i < tmdbKeys.length; i += 500) {
    const aliases = await db
      .selectFrom("external_aliases")
      .select(["identity_id", "value"])
      .where("provider", "=", "tmdb")
      .where("namespace", "=", "movie")
      .where("value", "in", tmdbKeys.slice(i, i + 500))
      .execute();
    for (const alias of aliases) {
      const entry = tmdbIds.get(alias.value)!;
      rows.push({ identity_id: alias.identity_id, kind: "movie", last_watched_at: watchedAt(entry.last_watched_at), plays: playCount(entry.plays), synced_at: syncedAt });
    }
  }

  const byTvdb = new Map<string, WatchedShow>();
  for (const entry of Array.isArray(shows) ? shows : []) {
    const tvdb = entry?.show?.ids?.tvdb;
    if (typeof tvdb === "number") byTvdb.set(String(tvdb), entry);
  }
  const tvdbKeys = [...byTvdb.keys()];
  for (let i = 0; i < tvdbKeys.length; i += 200) {
    const aliases = await db
      .selectFrom("external_aliases")
      .select(["identity_id", "value"])
      .where("provider", "=", "tvdb")
      .where("namespace", "=", "series")
      .where("value", "in", tvdbKeys.slice(i, i + 200))
      .execute();
    if (aliases.length === 0) continue;
    const episodes = await db
      .selectFrom("episodes")
      .select(["identity_id", "series_identity_id", "season_number", "episode_number"])
      .where("series_identity_id", "in", aliases.map((alias) => alias.identity_id))
      .execute();
    const episodeKey = new Map(episodes.map((episode) => [`${episode.series_identity_id}:${episode.season_number}:${episode.episode_number}`, episode.identity_id]));
    for (const alias of aliases) {
      for (const season of byTvdb.get(alias.value)?.seasons ?? []) {
        if (typeof season?.number !== "number") continue;
        for (const episode of season.episodes ?? []) {
          if (typeof episode?.number !== "number") continue;
          const id = episodeKey.get(`${alias.identity_id}:${season.number}:${episode.number}`);
          if (id) rows.push({ identity_id: id, kind: "episode", last_watched_at: watchedAt(episode.last_watched_at), plays: playCount(episode.plays), synced_at: syncedAt });
        }
      }
    }
  }

  const committed = await mutateAccount(account(credentials), async () => {
    if (!await currentAuth(credentials, auth)) return false;
    await db.transaction().execute(async (trx) => {
      await trx.deleteFrom("trakt_watched").execute();
      for (let i = 0; i < rows.length; i += 200)
        await trx
          .insertInto("trakt_watched")
          .values(rows.slice(i, i + 200))
          .onConflict((conflict) => conflict.column("identity_id").doNothing())
          .execute();
    });
    return true;
  });
  if (!committed) return { linked: false, movies: 0, episodes: 0 };
  return {
    linked: true,
    movies: rows.filter((row) => row.kind === "movie").length,
    episodes: rows.filter((row) => row.kind === "episode").length,
  };
}

export async function traktReportEnabled(db: Db): Promise<boolean> {
  const row = await db.selectFrom("app_settings").select("value").where("key", "=", TRAKT_REPORT_SETTING).executeTakeFirst();
  return row?.value === "1";
}

/**
 * FE094: report the movies and series that have a present file in Mediarr to the linked Trakt
 * collection (add only; Mediarr never removes anything from Trakt). The caller holds the
 * EXTERNAL_MUTATION grant. Bounded per run.
 */
export async function reportTraktCollection(
  db: Db,
  http: HttpRequester,
  credentials: TraktCredentials
): Promise<{ reported: boolean; movies: number; shows: number }> {
  if (!(await traktReportEnabled(db))) return { reported: false, movies: 0, shows: 0 };
  const auth = await traktAccessToken(http, credentials);
  if (!auth) return { reported: false, movies: 0, shows: 0 };
  const key = "trakt.collection.cursor";
  const scope = createHash("sha256").update(JSON.stringify([auth.clientId,
    await credentials.resolve("trakt", KEYS.revision) ?? "legacy"])).digest("hex");
  const saved = await db.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirst();
  let cursor = { movies: null as string | null, shows: null as string | null };
  try {
    const parsed = saved ? JSON.parse(saved.value) : null;
    if (parsed?.scope === scope && [parsed.movies, parsed.shows].every((after) => after === null || (typeof after === "string" && after.length <= 256)))
      cursor = { movies: parsed.movies, shows: parsed.shows };
  } catch { /* unknown bookkeeping starts a fresh bounded walk */ }
  let movieQuery = db
    .selectFrom("external_aliases as a")
    .innerJoin("movie_editions as me", "me.movie_identity_id", "a.identity_id")
    .innerJoin("movie_edition_files as mf", "mf.edition_id", "me.id")
    .innerJoin("file_assets as f", "f.id", "mf.file_asset_id")
    .select(["a.id", "a.value"])
    .distinct()
    .where("a.provider", "=", "tmdb")
    .where("a.namespace", "=", "movie")
    .where("f.missing_since", "is", null);
  if (cursor.movies) movieQuery = movieQuery.where("a.id", ">", cursor.movies);
  const movieIds = await movieQuery.orderBy("a.id").limit(5000).execute();
  let showQuery = db
    .selectFrom("external_aliases as a")
    .innerJoin("episodes as e", "e.series_identity_id", "a.identity_id")
    .innerJoin("episode_file_mappings as m", "m.episode_identity_id", "e.identity_id")
    .innerJoin("file_assets as f", "f.id", "m.file_asset_id")
    .select(["a.id", "a.value"])
    .distinct()
    .where("a.provider", "=", "tvdb")
    .where("a.namespace", "=", "series")
    .where("f.missing_since", "is", null);
  if (cursor.shows) showQuery = showQuery.where("a.id", ">", cursor.shows);
  const showIds = await showQuery.orderBy("a.id").limit(2000).execute();
  const providerIds = (rows: { value: string }[]) => [...new Set(rows.filter((row) => /^[1-9]\d*$/.test(row.value))
    .map((row) => Number(row.value)).filter(Number.isSafeInteger))];
  const movies = providerIds(movieIds).map((tmdb) => ({ ids: { tmdb } }));
  const showsBody = providerIds(showIds).map((tvdb) => ({ ids: { tvdb } }));
  if (!await currentAuth(credentials, auth)) return { reported: false, movies: 0, shows: 0 };
  if (movies.length || showsBody.length) try { await http.request(`${TRAKT_API}/sync/collection`, {
    method: "POST",
    headers: headers(auth.clientId, auth.accessToken),
    body: JSON.stringify({ movies, shows: showsBody }),
    timeoutMs: 60_000,
    maxResponseBytes: 1024 * 1024,
  }); } catch (error) {
    if (await rejectAccess(credentials, auth, error)) return { reported: false, movies: 0, shows: 0 };
    throw error;
  }
  await mutateAccount(account(credentials), async () => {
    if (!await currentAuth(credentials, auth)) return;
    // Advance only after a successful external handoff, or proof that this batch has no valid IDs.
    // Alias IDs provide a bounded stable key even when a provider's value is malformed.
    const value = JSON.stringify({ scope, movies: movieIds.length === 5000 ? movieIds.at(-1)!.id : null,
      shows: showIds.length === 2000 ? showIds.at(-1)!.id : null });
    if (value === saved?.value) return;
    await db.insertInto("app_settings").values({ key, value, updated_at: nowIso() })
      .onConflict((conflict) => saved
        ? conflict.column("key").doUpdateSet({ value, updated_at: nowIso() }).where("app_settings.value", "=", saved.value)
        : conflict.column("key").doNothing()).execute();
  });
  return { reported: true, movies: movies.length, shows: showsBody.length };
}

/** Whether an account is linked (never the token itself). */
export async function traktLinked(credentials: TraktCredentials): Promise<boolean> {
  return !unlinked(await credentials.resolve("trakt", KEYS.state)) && Boolean(await credentials.resolve("trakt", KEYS.access));
}
