import { approvedAudibleCover } from "../services/artwork-selection-evidence.js";
import { z } from "zod";
import { currentVideoComparisonScope } from "../services/videoComparisonAccess.js";
import { readSeriesNetworkLogo, isSeriesNetworkLogoPng } from "../services/seriesNetworkLogo.js";
import { creatorDisplayArtworkFingerprint, resolveCreatorDisplayArtwork } from "../services/creator-display-artwork.js";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  getArtworkSearchByTokenParamsSchema,
  getArtworkByKindByIdParamsSchema,
} from "@mediarr/contracts/requests/artwork";
import { sql, type Db } from "@mediarr/database";
import { SafeHttpClient, assertSafeUrl } from "@mediarr/networking";
import type { RegisteredRoot } from "@mediarr/workbench";
import type { FastifyInstance } from "fastify";
import { createHash, randomUUID } from "node:crypto";
import type { EventEmitter } from "node:events";
import { adultNotFound, isAdultIdentity } from "../services/adultScope.js";
import { PosterVariants } from "../services/posterVariants.js";
import { preferredPosterSelections } from "../services/posterPreference.js";
import {
  ARTWORK_SELECTION_PREFIX,
  artworkSelectionUrl,
} from "../services/artwork-selection-evidence.js";
import {
  forgetNoLocalArtwork,
  localArtworkFingerprint,
  localArtworkPresence,
  rememberNoLocalArtwork,
  resolveLocalArtwork,
} from "../services/local-artwork.js";

/**
 * Artwork proxy (§50). The browser never talks to a metadata CDN directly: it asks Mediarr for
 * `/artwork/:kind/:id`, Mediarr resolves the artwork URL IT previously stored for that identity,
 * fetches it through the SSRF-safe client and streams it back from its own origin. This keeps the
 * page CSP tight (`img-src 'self'`), gives a cache seam, and — critically — the proxy only ever
 * fetches a URL Mediarr itself recorded during metadata enrichment, whose host must be on an
 * explicit allowlist, so this can never become an open image proxy for arbitrary targets.
 */

const ART_FIELDS = { poster: ["poster", "cover"], backdrop: ["backdrop"] } as const;
type ArtKind = keyof typeof ART_FIELDS;

export async function selectedArtworkUrls(
  db: Db,
  ids: string[],
  kind: ArtKind
): Promise<Map<string, string>> {
  const urls = new Map<string, string>();
  if (!ids.length) return urls;
  const rows = await db
    .selectFrom("metadata_fields")
    .select([
      "identity_id",
      "field",
      "value",
      "source_provider",
      "source_id",
      "fetched_at",
      "locked",
    ])
    .where("identity_id", "in", ids)
    .where("field", "=", kind)
    .where("source_provider", "=", "manual")
    .where("locked", "=", 1)
    .where("source_id", "like", `${ARTWORK_SELECTION_PREFIX}%`)
    .where(
      sql<boolean>`length(value) <= 8192 and length(source_id) <= 128 and length(fetched_at) <= 64`
    )
    .execute();
  for (const row of rows) {
    try {
      const url = artworkSelectionUrl(row);
      if (url && approvedArtUrl(JSON.parse(row.value))) urls.set(row.identity_id, url);
    } catch {
      /* malformed legacy metadata never gets a selection URL */
    }
  }
  if (kind === "poster") {
    for (const [id, selection] of await preferredPosterSelections(db, ids)) {
      if (!urls.has(id)) urls.set(id, selection.displayUrl);
    }
  }
  return urls;
}

// Hosts Mediarr's own metadata providers store artwork on. A stored value pointing anywhere else is
// refused rather than fetched — defence in depth even though the value is not user-supplied.
const ALLOWED_ART_HOSTS = new Set([
  "image.tmdb.org",
  "artworks.thetvdb.com",
  "comicvine.gamespot.com",
  "covers.openlibrary.org",
  "coverartarchive.org",
  "images.igdb.com",
  // OM095: opt-in libretro box art for games (owner decision 2026-11-11)
  "thumbnails.libretro.com",
]);

// Display-sized posters are ~50-150 KB, so the byte cap, not the count, is what bounds memory.
const CACHE_MAX_ENTRIES = 1024;
const MAX_ART_BYTES = 15 * 1024 * 1024;
const CACHE_MAX_BYTES = 64 * 1024 * 1024;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const LOCAL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * TMDB serves fixed sizes. A card shows a poster about 200 px wide, so a 2000 px original is ~100x
 * the pixels it needs and pushes everything else out of the art cache. w500 stays sharp on a
 * high-density screen and on detail pages; backdrops get w1280. A stored size that is already
 * smaller is kept, so this never upscales.
 */
const TMDB_DISPLAY_WIDTH: Record<ArtKind, number> = { poster: 500, backdrop: 1280 };

/**
 * Owner decision 2026-11-05: the browser may keep non-Adult artwork privately (never a shared cache)
 * for a day, then revalidate by ETag. Adult art has its own route and stays no-store, as does every
 * other API response; plugins/securityHeaders.ts keeps this header only for this route's 200 and 304.
 */
export const ARTWORK_BROWSER_CACHE = "private, max-age=86400";

async function sendCacheableArt(
  req: { headers: Record<string, string | string[] | undefined> },
  reply: {
    header: (name: string, value: string) => unknown;
    getHeader?: (name: string) => unknown;
    code: (status: number) => { send: () => unknown };
    type: (contentType: string) => { send: (body: Buffer) => unknown };
  },
  art: { body: Buffer; contentType: string },
  variants?: PosterVariants
) {
  if (variants) {
    const accept = req.headers.accept;
    art = await variants.display(art, typeof accept === "string" ? accept : undefined);
    const existing = reply.getHeader?.("vary");
    const values = (Array.isArray(existing) ? existing.join(",") : typeof existing === "string" ? existing : "").split(",").map((value) => value.trim()).filter(Boolean);
    if (!values.some((value) => value.toLowerCase() === "accept")) values.push("Accept");
    reply.header("vary", values.join(", "));
  }
  const etag = `"${createHash("sha256").update(art.body).digest("base64url").slice(0, 27)}"`;
  reply.header("cache-control", ARTWORK_BROWSER_CACHE);
  reply.header("etag", etag);
  const match = req.headers["if-none-match"];
  if (
    (Array.isArray(match) ? match : [match]).some((value) => value?.split(/\s*,\s*/).includes(etag))
  )
    return reply.code(304).send();
  return reply.type(art.contentType).send(art.body);
}

/** MA033: the poster widths a card may ask for in its srcset (TMDB's own fixed sizes). */
export const POSTER_SRCSET_WIDTHS = [185, 342, 500] as const;

/** The `w` query of a poster request, when it names one of the srcset widths. */
export function requestedPosterWidth(value: unknown): number | undefined {
  const width = typeof value === "string" ? Number(value) : NaN;
  return (POSTER_SRCSET_WIDTHS as readonly number[]).includes(width) ? width : undefined;
}

export function displaySizedArtUrl(url: string, kind: ArtKind, width?: number): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.hostname !== "image.tmdb.org") return url;
  const match = /^\/t\/p\/(original|w(\d+))\//.exec(parsed.pathname);
  if (!match) return url;
  const target =
    kind === "poster" && width !== undefined
      ? Math.min(width, TMDB_DISPLAY_WIDTH.poster)
      : TMDB_DISPLAY_WIDTH[kind];
  if (match[2] !== undefined && Number(match[2]) <= target) return url;
  parsed.pathname = parsed.pathname.replace(/^\/t\/p\/[^/]+\//, `/t/p/w${target}/`);
  return parsed.toString();
}

export function approvedArtUrl(value: unknown): string | null {
  const audible = approvedAudibleCover(value);
  if (audible) return audible;
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      (!url.port || url.port === "443") &&
      (ALLOWED_ART_HOSTS.has(url.hostname) ||
        url.hostname.endsWith(".mzstatic.com") ||
        ((url.hostname === "archive.org" || url.hostname.endsWith(".archive.org")) &&
          /^\/(?:(?:download|\d+\/items)\/)?mbid-[a-f0-9-]+\//i.test(url.pathname)))
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

interface CachedArt {
  body: Buffer;
  contentType: string;
  expiresAt: number;
  fingerprint?: string | undefined;
}

type ArtworkPolicy = "provider" | "podcast";
function podcastImageUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      (url.port && url.port !== "443")
    )
      return null;
    assertSafeUrl(url, { allowPrivateHosts: [] });
    return url.toString();
  } catch {
    return null;
  }
}
const searchRegistries = new WeakMap<
  Db,
  Map<string, { url: string; expiresAt: number; policy: ArtworkPolicy }>
>();
/** Only parsed feed artwork enters this registry; no browser-supplied proxy target is accepted. */
export function podcastArtworkUrl(db: Db, value: string | null | undefined): string | null {
  return registerSearchArtwork(db, podcastImageUrl(value), "podcast");
}
/** Only provider search adapters call this; URLs are never accepted from browser input. */
export function searchArtworkUrl(db: Db, value: string | null | undefined): string | null {
  return registerSearchArtwork(db, approvedArtUrl(value), "provider");
}
function registerSearchArtwork(db: Db, url: string | null, policy: ArtworkPolicy): string | null {
  if (!url) return null;
  let registry = searchRegistries.get(db);
  if (!registry) searchRegistries.set(db, (registry = new Map()));
  const now = Date.now();
  for (const [token, entry] of registry) {
    if (entry.expiresAt <= now) registry.delete(token);
    else if (entry.url === url && entry.policy === policy) {
      entry.expiresAt = now + 60 * 60 * 1000;
      return `/api/v1/artwork/search/${token}`;
    }
  }
  while (registry.size >= 2048) registry.delete(registry.keys().next().value!);
  const token = randomUUID();
  registry.set(token, { url, policy, expiresAt: now + 60 * 60 * 1000 });
  return `/api/v1/artwork/search/${token}`;
}

/**
 * MA042: the art requests a freshly imported title's cards and hero make first. Warming exactly
 * these keeps "Recently added" on Start from waiting on the CDN; nothing else is prefetched.
 */
export const WARM_ART_REQUESTS: readonly { kind: ArtKind; width?: number }[] = [
  { kind: "poster" },
  { kind: "poster", width: 342 },
  { kind: "backdrop" },
];

export function registerArtworkRoutes(
  app: FastifyInstance,
  db: Db,
  roots: RegisteredRoot[] = [],
  /** MA042: the runtime's live event stream; an `import.completed` warms that title's artwork */
  liveEvents?: Pick<EventEmitter, "on" | "off">
): void {
  const http = new SafeHttpClient({
    // Artwork lives on public CDNs only; no private-host exceptions, and the host allowlist below
    // is the real gate.
    allowPrivateHosts: [],
    userAgent: "Mediarr/Artwork",
    timeoutMs: 10_000,
    maxResponseBytes: MAX_ART_BYTES,
    maxRedirects: 0,
    retries: 1,
    maxConcurrencyPerHost: 6,
  });
  app.addHook("onClose", async () => {
    searchRegistries.delete(db);
    await http.close();
  });

  // Remote bytes use a policy/URL key; local bytes are retained only while the current attachment
  // and sidecar fingerprint agrees. Neither a new sidecar nor a changed attached file waits for TTL.
  const cache = new Map<string, CachedArt>();
  const posterVariants = new PosterVariants();
  let cacheBytes = 0;
  const forget = (url: string): void => {
    cacheBytes -= cache.get(url)?.body.byteLength ?? 0;
    cache.delete(url);
  };
  const remember = (url: string, art: CachedArt): void => {
    forget(url);
    cache.set(url, art);
    cacheBytes += art.body.byteLength;
    while (cache.size > CACHE_MAX_ENTRIES || cacheBytes > CACHE_MAX_BYTES) {
      const oldest = cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      forget(oldest);
    }
  };

  async function remoteArt(
    initialUrl: string,
    policy: ArtworkPolicy = "provider"
  ): Promise<CachedArt> {
    const cacheKey = `${policy}:${initialUrl}`;
    const cached = cache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      remember(cacheKey, cached);
      return cached;
    }
    let url = initialUrl;
    for (let redirects = 0; redirects <= 3; redirects++) {
      const res = await http.request(url, {
        method: "GET",
        redirect: "manual",
        maxResponseBytes: MAX_ART_BYTES,
      });
      if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
        const location = res.headers.location;
        const next =
          typeof location === "string"
            ? (policy === "podcast" ? podcastImageUrl : approvedArtUrl)(
                new URL(location, url).toString()
              )
            : null;
        if (!next)
          throw new AppError(
            ErrorCode.INTERNAL,
            applicationMessage("apiMessage.artwork_redirect_is_not_approved_3ff8f93dcd"),
            502
          );
        url = next;
        continue;
      }
      if (res.statusCode === 404)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.no_artwork_for_this_item_f785f4fdf0"),
          404
        );
      if (res.statusCode !== 200)
        throw new AppError(
          ErrorCode.INTERNAL,
          applicationMessage("apiMessage.artwork_provider_is_unavailable_34d5f69331"),
          502
        );
      const header = res.headers["content-type"];
      const contentType =
        typeof header === "string" ? header.split(";")[0]!.trim().toLowerCase() : "";
      if (
        !["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"].includes(contentType)
      )
        throw new AppError(
          ErrorCode.INTERNAL,
          applicationMessage("apiMessage.artwork_response_was_not_an_53b4dd4383"),
          502
        );
      const art = {
        body: Buffer.from(res.body),
        contentType,
        expiresAt: Date.now() + CACHE_TTL_MS,
      };
      remember(cacheKey, art);
      return art;
    }
    throw new AppError(
      ErrorCode.INTERNAL,
      applicationMessage("apiMessage.artwork_redirect_limit_exceeded_bd0387cc45"),
      502
    );
  }

  let localActive = 0;
  const localWaiters: (() => void)[] = [];
  const pending = new Map<string, Promise<Pick<CachedArt, "body" | "contentType"> | null>>();
  async function localArt(id: string, kind: ArtKind = "poster"): Promise<Pick<CachedArt, "body" | "contentType"> | null> {
    const pendingKey = `${kind}:${id}`;
    if (pending.has(pendingKey)) return pending.get(pendingKey)!;
    if (localWaiters.length >= 128)
      throw new AppError(
        ErrorCode.INTERNAL,
        applicationMessage("apiMessage.artwork_queue_is_busy_retry_2e036fa352"),
        503
      );
    const task = (async () => {
      // Four at a time: each extraction is mostly waiting on the share and on ffprobe/ffmpeg.
      if (localActive >= 4) await new Promise<void>((resolve) => localWaiters.push(resolve));
      else localActive++;
      try {
        const key = `local:${kind}:${id}`;
        const fingerprintFor = async () => await creatorDisplayArtworkFingerprint(db, id, kind, roots) ?? (kind === "poster" ? await localArtworkFingerprint(db, id, roots) : null);
        const fingerprint = await fingerprintFor();
        const cached = cache.get(key);
        if (
          cached &&
          fingerprint &&
          cached.fingerprint === fingerprint &&
          cached.expiresAt > Date.now()
        ) {
          remember(key, cached);
          return cached;
        }
        if (cached) forget(key);
        const resolved = await resolveCreatorDisplayArtwork(db, id, kind, roots) ?? (kind === "poster" ? await resolveLocalArtwork(db, id, roots) : null);
        if (!resolved) {
          if (kind === "poster") rememberNoLocalArtwork(id);
          return null;
        }
        if (kind === "poster") forgetNoLocalArtwork(id);
        const art = {
          body: resolved.bytes,
          contentType: resolved.mediaType,
          // The fingerprint is checked on every read, so a local cover can stay longer than remote art.
          expiresAt: Date.now() + LOCAL_CACHE_TTL_MS,
          fingerprint: fingerprint ?? undefined,
        };
        if (fingerprint && fingerprint === (await fingerprintFor()))
          remember(key, art);
        return art;
      } finally {
        const next = localWaiters.shift();
        if (next) next();
        else localActive--;
      }
    })();
    pending.set(pendingKey, task);
    try {
      return await task;
    } finally {
      pending.delete(pendingKey);
    }
  }

  app.get(
    "/artwork/search/:token",
    {
      schema: { params: getArtworkSearchByTokenParamsSchema, tags: ["artwork"] },
    },
    async (req, reply) => {
      const { token } = req.params as { token: string };
      const entry = searchRegistries.get(db)?.get(token);
      if (!entry || entry.expiresAt <= Date.now())
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.search_artwork_expired_refresh_the_9445e909ea"),
          404
        );
      const art = await remoteArt(entry.url, entry.policy);
      return reply.type(art.contentType).send(art.body);
    }
  );

  async function resolveArtUrl(identityId: string, kind: ArtKind): Promise<string | null> {
    if (kind === "poster") {
      const preferred = (await preferredPosterSelections(db, [identityId])).get(identityId);
      if (preferred) return preferred.url;
    }
    const rows = await db
      .selectFrom("metadata_fields")
      .select(["field", "value"])
      .where("identity_id", "=", identityId)
      .where("field", "in", ART_FIELDS[kind])
      .execute();
    for (const field of ART_FIELDS[kind]) {
      const row = rows.find((candidate) => candidate.field === field);
      if (!row) continue;
      try {
        const url = approvedArtUrl(JSON.parse(row.value));
        if (url) return url;
      } catch {
        /* malformed provider field: try the next supported field */
      }
    }
    return null;
  }

  /**
   * OM021: where the artwork shown for an identity comes from, for the cover lightbox. Read only:
   * the provider and host Mediarr recorded, a local file next to the media, or nothing known.
   * Never returns the full remote URL or any credential that may sit in it.
   */
  app.get(
    "/artwork/:kind/:id/source",
    {
      schema: {
        params: getArtworkByKindByIdParamsSchema,
        tags: ["artwork"],
      },
    },
    async (req) => {
      const { kind, id } = req.params as { kind: ArtKind; id: string };
      if (await isAdultIdentity(db, id)) throw adultNotFound();
      if (kind === "poster") {
        const preferred = (await preferredPosterSelections(db, [id])).get(id);
        if (preferred) return { source: "provider" as const, provider: preferred.provider,
          host: "image.tmdb.org", fetchedAt: preferred.fetchedAt, language: preferred.language };
      }
      const rows = await db
        .selectFrom("metadata_fields")
        .select(["field", "value", "source_provider", "fetched_at"])
        .where("identity_id", "=", id)
        .where("field", "in", ART_FIELDS[kind])
        .execute();
      for (const field of ART_FIELDS[kind]) {
        const row = rows.find((candidate) => candidate.field === field);
        if (!row) continue;
        let url: string | null = null;
        try {
          url = approvedArtUrl(JSON.parse(row.value));
        } catch {
          url = null;
        }
        if (!url) continue;
        let host: string | null = null;
        try {
          host = new URL(url).hostname;
        } catch {
          host = null;
        }
        return { source: "provider" as const, provider: row.source_provider, host, fetchedAt: row.fetched_at };
      }
      if ((await creatorDisplayArtworkFingerprint(db, id, kind, roots)) || kind === "poster" && (await localArtworkPresence(db, [id])).has(id))
        return { source: "local" as const, provider: null, host: null, fetchedAt: null };
      return { source: "none" as const, provider: null, host: null, fetchedAt: null };
    }
  );

  // MA042: warm a newly imported title's poster and backdrop into the cache above. Bounded: one
  // title at a time, a short queue, duplicates dropped, failures ignored (the card falls back as usual).
  const warmQueue: string[] = [];
  let warming = false;
  const warmNext = async (): Promise<void> => {
    if (warming) return;
    warming = true;
    try {
      while (warmQueue.length > 0) {
        const id = warmQueue.shift()!;
        if (await isAdultIdentity(db, id).catch(() => true)) continue;
        for (const request of WARM_ART_REQUESTS) {
          const url = await resolveArtUrl(id, request.kind).catch(() => null);
          if (!url) continue;
          await remoteArt(displaySizedArtUrl(url, request.kind, request.width)).catch(() => undefined);
        }
      }
    } finally {
      warming = false;
    }
  };
  const onEvent = (event: { type?: unknown; resourceRef?: unknown }) => {
    if (event.type !== "import.completed" || typeof event.resourceRef !== "string") return;
    void warmIdentityForRef(db, event.resourceRef)
      .then((id) => {
        if (!id || warmQueue.includes(id) || warmQueue.length >= 32) return;
        warmQueue.push(id);
        return warmNext();
      })
      .catch(() => undefined);
  };
  if (liveEvents) {
    liveEvents.on("event", onEvent);
    app.addHook("onClose", async () => {
      liveEvents.off("event", onEvent);
      warmQueue.length = 0;
    });
  }

  app.get("/artwork/network/:id", {
    schema: { params: z.object({ id: z.uuid() }).strict(), querystring: z.object({ v: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict(), tags: ["artwork"] },
  }, async (req, reply) => {
    const scope = await currentVideoComparisonScope(req, db), { id } = req.params as { id: string };
    if (await isAdultIdentity(db, id)) throw adultNotFound();
    const source = await readSeriesNetworkLogo(db, id), version = (req.query as { v?: string }).v;
    if (!source || version !== undefined && version !== source.revision) throw new AppError(ErrorCode.NOT_FOUND, "No current network logo is recorded", 404);
    const art = await remoteArt(source.remoteUrl);
    if (art.contentType !== "image/png" || !isSeriesNetworkLogoPng(art.body)) throw new AppError(ErrorCode.NOT_FOUND, "A bounded raster network logo is unavailable", 404);
    if ((await currentVideoComparisonScope(req, db)).key !== scope.key) throw new AppError(ErrorCode.FORBIDDEN, "Current artwork scope changed", 403);
    if (await isAdultIdentity(db, id) || (await readSeriesNetworkLogo(db, id))?.revision !== source.revision) throw new AppError(ErrorCode.NOT_FOUND, "Current network logo changed", 404);
    reply.header("Vary", "Cookie").header("X-Content-Type-Options", "nosniff");
    return sendCacheableArt(req, reply, art);
  });
  app.get(
    "/artwork/:kind/:id",
    {
      schema: {
        params: getArtworkByKindByIdParamsSchema,
        tags: ["artwork"],
      },
    },
    async (req, reply) => {
      const { kind, id } = req.params as { kind: ArtKind; id: string };
      // adult art is served only by its own gated route, never by the shared artwork proxy
      if (await isAdultIdentity(db, id)) throw adultNotFound();
      const url = await resolveArtUrl(id, kind);
      if (!url) {
        const local = await localArt(id, kind);
        if (!local)
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.no_artwork_for_this_item_f785f4fdf0"),
            404
          );
        return sendCacheableArt(req, reply, local, kind === "poster" ? posterVariants : undefined);
      }

      let art: CachedArt;
      try {
        // MA033: a srcset candidate asks for a smaller TMDB size; anything else gets the display size.
        const width =
          kind === "poster" ? requestedPosterWidth((req.query as { w?: unknown } | undefined)?.w) : undefined;
        const sized = displaySizedArtUrl(url, kind, width);
        try {
          art = await remoteArt(sized);
        } catch (cause) {
          // A provider without that size still has the original.
          if (sized === url) throw cause;
          art = await remoteArt(url);
        }
      } catch (cause) {
        const local = await localArt(id, kind);
        if (local) return sendCacheableArt(req, reply, local, kind === "poster" ? posterVariants : undefined);
        if (cause instanceof AppError) throw cause;
        throw new AppError(
          ErrorCode.INTERNAL,
          applicationMessage("apiMessage.artwork_could_not_be_fetched_202aca8dd4"),
          502
        );
      }
      return sendCacheableArt(req, reply, art, kind === "poster" ? posterVariants : undefined);
    }
  );
}

/** MA042: the title whose artwork an import of `resourceRef` shows; an episode resolves to its series. */
export async function warmIdentityForRef(db: Db, resourceRef: string): Promise<string | null> {
  const episode = /^episode:([^:]+)$/.exec(resourceRef);
  if (episode) {
    const row = await db
      .selectFrom("episodes")
      .select("series_identity_id")
      .where("identity_id", "=", episode[1]!)
      .executeTakeFirst();
    return row?.series_identity_id ?? null;
  }
  return posterIdentityForRef(resourceRef);
}

/**
 * The identity whose poster represents a resource reference in a transfer row (VI008): the title of
 * `movie:<id>`, `series:<id>`, `book:<id>` and the series of `season:<seriesId>:<n>`. An episode
 * reference names the episode identity, which carries no poster; its row shows the media icon.
 */
export function posterIdentityForRef(resourceRef: string | null | undefined): string | null {
  if (!resourceRef) return null;
  const match = /^([a-z][a-z-]*):([^:]+)/.exec(resourceRef);
  if (!match) return null;
  const [, kind, id] = match;
  if (kind === "episode" || !id) return null;
  return id;
}

/** `posterUrl` per resource reference for a page of transfer rows, one bounded query each. */
export async function posterUrlsForRefs(db: Db, refs: (string | null)[]): Promise<Map<string, string>> {
  const byRef = new Map<string, string>();
  const ids = [...new Set(refs.map(posterIdentityForRef).filter((id): id is string => id !== null))];
  if (ids.length === 0) return byRef;
  const [present, selected] = await Promise.all([
    artworkPresence(db, ids, "poster"),
    selectedArtworkUrls(db, ids, "poster"),
  ]);
  for (const ref of refs) {
    const id = posterIdentityForRef(ref);
    if (!ref || !id) continue;
    const url = selected.get(id) ?? (present.has(id) ? `/api/v1/artwork/poster/${id}` : null);
    if (url) byRef.set(ref, url);
  }
  return byRef;
}

/** Whole libraries are asked in chunks so the statement stays under SQLite's bind limit. */
const ARTWORK_PRESENCE_CHUNK = 500;

/**
 * For a page of identities, which ones have a stored artwork field of `kind`. Used by list
 * endpoints to tell the client whether to render a poster or its typographic fallback — one bounded
 * query per page, never one per row.
 */
export async function artworkPresence(
  db: Db,
  identityIds: string[],
  kind: ArtKind
): Promise<Set<string>> {
  if (identityIds.length === 0) return new Set();
  const unique = [...new Set(identityIds)];
  const present = new Set<string>();
  for (let offset = 0; offset < unique.length; offset += ARTWORK_PRESENCE_CHUNK) {
    const chunk = unique.slice(offset, offset + ARTWORK_PRESENCE_CHUNK);
    const rows = await db
      .selectFrom("metadata_fields")
      .select(["identity_id", "value"])
      .where("field", "in", ART_FIELDS[kind])
      .where("identity_id", "in", chunk)
      .execute();
    for (const row of rows) {
      try {
        if (approvedArtUrl(JSON.parse(row.value)) !== null) present.add(row.identity_id);
      } catch {
        // a malformed provider field is not artwork
      }
    }
    if (kind === "poster") {
      for (const id of (await preferredPosterSelections(db, chunk)).keys()) present.add(id);
      const local = await localArtworkPresence(
        db,
        chunk.filter((id) => !present.has(id))
      );
      for (const id of local) present.add(id);
    }
  }
  return present;
}
