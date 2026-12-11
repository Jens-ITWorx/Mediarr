import { randomUUID, createHash } from "node:crypto";
import { z } from "zod";
import { sql, type Db } from "@mediarr/database";
import { IdentityRepository } from "@mediarr/domain";
import type { ProviderCredentialStore } from "@mediarr/metadata";
import { SafeHttpClient, type HttpRequester } from "@mediarr/networking";
import { lockCustomFormats } from "@mediarr/release-engine";

export const IGDB_KEYS = ["IGDB_CLIENT_ID", "IGDB_CLIENT_SECRET"];
const platforms: Record<string, number> = {
  PC: 6,
  NGC: 21,
  WII: 5,
  SWITCH: 130,
  PS4: 48,
  PS5: 167,
  PSV: 46,
  NDS: 20,
  PSP: 38,
  GBA: 24,
  N64: 4,
  "3DS": 37,
  PS2: 8,
  PS3: 9,
  PS1: 7,
  SNES: 19,
  GBC: 22,
  GB: 33,
  NES: 18,
};
/** OM091: whether a Mediarr platform can be searched on IGDB at all. */
export const igdbPlatformSupported = (platform: string): boolean =>
  Object.hasOwn(platforms, platform.toUpperCase());
const candidateSchema = z.object({
  id: z.number().int().positive(),
  name: z.string().min(1).max(500),
  platforms: z.array(z.object({ id: z.number().int(), name: z.string().max(200) })).max(100),
  cover: z
    .object({
      image_id: z
        .string()
        .regex(/^[a-zA-Z0-9_]+$/)
        .max(100),
    })
    .optional(),
  // OM103: documented image IDs only; never trust provider-supplied remote URLs.
  // https://api-docs.igdb.com/#images
  screenshots: z.preprocess(value => Array.isArray(value) ? value.slice(0, 20) : value,
    z.array(z.object({ image_id: z.string().regex(/^[a-zA-Z0-9_]+$/).max(100) })).max(20)).optional(),
  first_release_date: z.number().finite().optional(),
  // OM097: descriptive game info, stored with the reviewed match.
  summary: z.string().max(10_000).optional(),
  genres: z
    .array(z.object({ id: z.number().int(), name: z.string().max(200) }))
    .max(50)
    .optional(),
  involved_companies: z
    .array(
      z.object({
        id: z.number().int(),
        developer: z.boolean().optional(),
        company: z.object({ id: z.number().int(), name: z.string().max(300) }).optional(),
      })
    )
    .max(100)
    .optional(),
  // OM101: the franchise(s) and series collection(s) IGDB files the game under.
  franchises: z
    .array(z.object({ id: z.number().int(), name: z.string().max(300) }))
    .max(20)
    .optional(),
  collections: z
    .array(z.object({ id: z.number().int(), name: z.string().max(300) }))
    .max(20)
    .optional(),
});
const IGDB_FIELDS =
  "name,platforms.name,cover.image_id,screenshots.image_id,first_release_date,summary,genres.name,involved_companies.developer,involved_companies.company.name,franchises.name,collections.name";

/** OM097: the readable game facts kept from a reviewed IGDB match (field `igdbInfo`). */
export interface IgdbGameInfo {
  summary: string | null;
  genres: string[];
  developers: string[];
  year: number | null;
  /** OM101: franchise and series names; absent on matches reviewed before it was recorded */
  franchises?: string[];
  releaseDate?: string | null;
  screenshotImageIds?: string[];
}
export function igdbGameInfo(candidate: z.infer<typeof candidateSchema>): IgdbGameInfo {
  const year =
    candidate.first_release_date === undefined
      ? null
      : new Date(candidate.first_release_date * 1000).getUTCFullYear();
  return {
    ...(candidate.screenshots === undefined ? {} : { screenshotImageIds: [...new Set(candidate.screenshots.map(x => x.image_id))] }),
    summary: candidate.summary?.trim() || null,
    genres: [
      ...new Set((candidate.genres ?? []).map((genre) => genre.name.trim()).filter(Boolean)),
    ],
    developers: [
      ...new Set(
        (candidate.involved_companies ?? [])
          .filter((company) => company.developer && company.company)
          .map((company) => company.company!.name.trim())
          .filter(Boolean)
      ),
    ],
    year: year !== null && Number.isFinite(year) ? year : null,
    releaseDate:
      candidate.first_release_date === undefined || !Number.isFinite(year)
        ? null
        : new Date(candidate.first_release_date * 1000).toISOString(),
    franchises: [
      ...new Set(
        [...(candidate.franchises ?? []), ...(candidate.collections ?? [])]
          .map((entry) => entry.name.trim())
          .filter(Boolean)
      ),
    ],
  };
}
const igdbInfoSchema = z.object({
  summary: z.string().max(10_000).nullable(),
  genres: z.array(z.string().max(200)).max(50),
  developers: z.array(z.string().max(300)).max(100),
  year: z.number().int().nullable(),
  franchises: z.array(z.string().max(300)).max(40).optional(),
  releaseDate: z.string().datetime().nullable().optional(),
  screenshotImageIds: z.array(z.string().regex(/^[a-zA-Z0-9_]+$/).max(100)).max(20).optional(),
});
/** Reads a stored `igdbInfo` value; anything malformed reads as unknown rather than failing. */
export function parseIgdbGameInfo(value: string | null | undefined): IgdbGameInfo | null {
  if (!value) return null;
  try {
    const parsed = igdbInfoSchema.safeParse(JSON.parse(value));
    if (!parsed.success) return null;
    const { franchises, releaseDate, screenshotImageIds, ...info } = parsed.data;
    return {
      ...info,
      ...(franchises === undefined ? {} : { franchises }),
      ...(releaseDate === undefined ? {} : { releaseDate }),
      ...(screenshotImageIds === undefined ? {} : { screenshotImageIds }),
    };
  } catch {
    return null;
  }
}
export type IgdbCandidate = z.infer<typeof candidateSchema> & {
  posterUrl: string;
  reviewToken: string;
};
const fingerprint = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Explicit matches only: no filename heuristics and no writes to media files. */
export class IgdbArtworkService {
  private wishlistReviews = new Map<
    string,
    {
      platformId: string;
      platformName: string;
      candidate: string;
      providerId: number;
      expires: number;
    }
  >();
  private token: { value: string; expires: number; credentials: string } | null = null;
  private reviews = new Map<
    string,
    { gameId: string; candidate: string; source: string; expires: number; providerId: number }
  >();
  private tail: Promise<unknown> = Promise.resolve();
  private lastRequest = 0;
  private pending = 0;
  constructor(
    private db: Db,
    private credentials: ProviderCredentialStore,
    private http: HttpRequester = new SafeHttpClient({
      allowPrivateHosts: [],
      timeoutMs: 10000,
      maxResponseBytes: 512 * 1024,
      retries: 0,
      maxRedirects: 0,
      maxConcurrencyPerHost: 1,
    }),
    private pause: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms))
  ) {}

  async close(): Promise<void> {
    await this.tail;
    if (this.http instanceof SafeHttpClient) await this.http.close();
    this.clear();
  }
  clear(): void {
    this.token = null;
    this.reviews.clear();
    this.wishlistReviews.clear();
  }
  private async request(body: string): Promise<unknown> {
    if (this.pending >= 8) throw new Error("IGDB request queue is busy. Retry shortly.");
    this.pending++;
    const work = async () => {
      const clientId = await this.credentials.resolve("igdb", IGDB_KEYS[0]!);
      const secret = await this.credentials.resolve("igdb", IGDB_KEYS[1]!);
      if (!clientId || !secret) throw new Error("Save IGDB Client ID and Client Secret first.");
      const credentialHash = fingerprint([clientId, secret]);
      for (let attempt = 0; attempt < 2; attempt++) {
        if (
          !this.token ||
          this.token.expires <= Date.now() ||
          this.token.credentials !== credentialHash
        ) {
          const response = await this.http.request("https://id.twitch.tv/oauth2/token", {
            method: "POST",
            redirect: "manual",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              client_id: clientId,
              client_secret: secret,
              grant_type: "client_credentials",
            }).toString(),
            maxResponseBytes: 16384,
          });
          if (response.statusCode !== 200)
            throw new Error(
              "IGDB authentication failed. Check the Twitch application credentials."
            );
          const token = z
            .object({
              access_token: z.string().min(1).max(4096),
              expires_in: z.number().positive().finite(),
            })
            .parse(response.json());
          this.token = {
            value: token.access_token,
            expires: Date.now() + Math.max(0, token.expires_in - 60) * 1000,
            credentials: credentialHash,
          };
        }
        await this.pause(Math.max(0, 300 - (Date.now() - this.lastRequest)));
        this.lastRequest = Date.now();
        try {
          const response = await this.http.request("https://api.igdb.com/v4/games", {
            method: "POST",
            redirect: "manual",
            headers: {
              "Client-ID": clientId,
              Authorization: `Bearer ${this.token.value}`,
              "content-type": "text/plain",
            },
            body,
            maxResponseBytes: 512 * 1024,
          });
          if (response.statusCode === 401 && attempt === 0) {
            this.token = null;
            continue;
          }
          if (response.statusCode !== 200)
            throw new Error(`IGDB request failed (${response.statusCode}).`);
          return response.json();
        } catch (error) {
          if ((error as { statusCode?: number }).statusCode === 401 && attempt === 0) {
            this.token = null;
            continue;
          }
          throw new Error(
            "IGDB request failed. Check credentials or retry after the provider rate limit clears."
          );
        }
      }
      throw new Error("IGDB authentication could not be renewed.");
    };
    const result = this.tail
      .then(work, work)
      .catch(() => {
        throw new Error(
          "IGDB request failed. Check your Twitch credentials or retry after provider limits clear."
        );
      })
      .finally(() => {
        this.pending--;
      });
    this.tail = result.catch(() => undefined);
    return result;
  }
  private async source(gameId: string, db = this.db) {
    const game = await db
      .selectFrom("games as g")
      .innerJoin("game_platforms as p", "p.id", "g.platform_id")
      .select(["g.identity_id", "g.title", "p.name as platform"])
      .where("g.identity_id", "=", gameId)
      .executeTakeFirst();
    if (!game) throw new Error("Game not found.");
    const platformId = platforms[game.platform.toUpperCase()];
    if (!platformId)
      throw new Error(`IGDB platform mapping is not available for ${game.platform}.`);
    const metadata = await db
      .selectFrom("metadata_fields")
      .selectAll()
      .where("identity_id", "=", gameId)
      .where("field", "in", ["poster", "cover", "igdbArtwork", "igdbInfo"])
      .orderBy("field")
      .execute();
    if (metadata.some((row) => row.locked))
      throw new Error(
        "Artwork metadata is manually locked. Reconcile the lock before choosing a provider match."
      );
    return { game, platformId, metadata, fingerprint: fingerprint([game, metadata]) };
  }
  /** Fileless wishlist entries use the same reviewed provider identity as owned games. */
  async wishlistPlatforms() {
    const rows = await this.db
      .selectFrom("game_platforms")
      .selectAll()
      .where(sql<string>`upper(name)`, "in", Object.keys(platforms))
      .limit(1001)
      .execute();
    if (rows.length > 1000) throw new Error("Platform catalogue requires reconciliation.");
    return {
      platforms: Object.keys(platforms)
        .sort()
        .flatMap((name) => {
          const matching = rows.filter((row) => row.name.toUpperCase() === name);
          if (matching.length > 1) return [];
          const registered = matching[0];
          return [
            {
              id: registered?.id ?? `igdb-platform:${name}`,
              name,
              registered: Boolean(registered),
            },
          ];
        }),
    };
  }

  async searchWishlist(platformId: string, query: string) {
    let platform = await this.db
      .selectFrom("game_platforms")
      .selectAll()
      .where("id", "=", platformId)
      .executeTakeFirst();
    const catalogName = platformId.startsWith("igdb-platform:")
      ? platformId.slice("igdb-platform:".length)
      : null;
    if (!platform && catalogName && Object.hasOwn(platforms, catalogName))
      platform = { id: platformId, name: catalogName, maker: null };
    const providerPlatform = platform && platforms[platform.name.toUpperCase()];
    if (!platform || !providerPlatform) throw new Error("Unsupported game platform.");
    const term = query.trim();
    if (!term || term.length > 200)
      throw new Error("Enter a game title of at most 200 characters.");
    const candidates = z
      .array(candidateSchema)
      .max(20)
      .parse(
        await this.request(
          `search ${JSON.stringify(term)}; fields ${IGDB_FIELDS}; where platforms = (${providerPlatform}); limit 20;`
        )
      );
    for (const [token, review] of this.wishlistReviews)
      if (review.expires <= Date.now()) this.wishlistReviews.delete(token);
    return {
      candidates: candidates
        .filter((candidate) => candidate.platforms.some((p) => p.id === providerPlatform))
        .map((candidate) => {
          if (this.wishlistReviews.size >= 100)
            this.wishlistReviews.delete(this.wishlistReviews.keys().next().value!);
          const reviewToken = randomUUID();
          this.wishlistReviews.set(reviewToken, {
            platformId,
            platformName: platform.name,
            candidate: fingerprint(candidate),
            providerId: candidate.id,
            expires: Date.now() + 10 * 60_000,
          });
          return {
            providerId: candidate.id,
            title: candidate.name,
            platforms: candidate.platforms,
            info: igdbGameInfo(candidate),
            reviewToken,
          };
        }),
    };
  }

  async addWishlist(
    reviewToken: string,
    authorize?: (transaction: Db) => Promise<void>
  ): Promise<string> {
    const review = this.wishlistReviews.get(reviewToken);
    if (!review || review.expires <= Date.now())
      throw new Error("The game review expired. Search again.");
    const candidates = z
      .array(candidateSchema)
      .max(1)
      .parse(
        await this.request(`fields ${IGDB_FIELDS}; where id = ${review.providerId}; limit 1;`)
      );
    const candidate = candidates[0];
    if (
      !candidate ||
      fingerprint(candidate) !== review.candidate ||
      candidate.id !== review.providerId
    )
      throw new Error("The provider match changed. Search and review again.");
    const id = await this.db.transaction().execute(async (tx) => {
      await authorize?.(tx);
      await lockCustomFormats(tx);
      if (review.expires <= Date.now()) throw new Error("The game review expired. Search again.");
      let platform = await tx
        .selectFrom("game_platforms")
        .selectAll()
        .where("id", "=", review.platformId)
        .executeTakeFirst();
      if (
        !platform &&
        review.platformId === `igdb-platform:${review.platformName}` &&
        Object.hasOwn(platforms, review.platformName)
      ) {
        const matches = await tx
          .selectFrom("game_platforms")
          .selectAll()
          .where(sql<string>`upper(name)`, "=", review.platformName)
          .limit(2)
          .execute();
        if (matches.length > 1) throw new Error("The game platform requires reconciliation.");
        platform = matches[0];
        if (!platform) {
          platform = { id: randomUUID(), name: review.platformName, maker: null };
          await tx.insertInto("game_platforms").values(platform).execute();
        }
      }
      if (
        !platform ||
        platform.name.toUpperCase() !== review.platformName.toUpperCase() ||
        !candidate.platforms.some((p) => p.id === platforms[platform.name.toUpperCase()])
      )
        throw new Error("The game platform changed. Search and review again.");
      const aliases = await tx
        .selectFrom("external_aliases")
        .select("identity_id")
        .where("provider", "=", "igdb")
        .where("namespace", "=", "game")
        .where("value", "=", String(candidate.id))
        .execute();
      // Never adopt, merge or silently re-monitor another identity (including owned games).
      if (aliases.length)
        throw new Error("This IGDB game is already linked. Use its existing identity.");
      const identity = new IdentityRepository(tx);
      const gameId = await identity.create("game");
      await tx
        .insertInto("games")
        .values({
          identity_id: gameId,
          platform_id: platform.id,
          title: candidate.name,
          monitored: 1,
        })
        .execute();
      await identity.setExternalAlias(gameId, {
        provider: "igdb",
        namespace: "game",
        value: String(candidate.id),
      });
      const fields: Record<string, unknown> = {
        igdbInfo: igdbGameInfo(candidate),
        gameWishlist: { providerId: candidate.id, reviewed: true },
        ...(candidate.cover
          ? {
              poster: `https://images.igdb.com/igdb/image/upload/t_cover_big/${candidate.cover.image_id}.jpg`,
            }
          : {}),
      };
      for (const [field, value] of Object.entries(fields))
        await tx
          .insertInto("metadata_fields")
          .values({
            identity_id: gameId,
            field,
            value: JSON.stringify(value),
            source_provider: "igdb",
            source_id: String(candidate.id),
            fetched_at: new Date().toISOString(),
            confidence: 1,
            locked: 0,
            locked_at: null,
            stale: 0,
          })
          .execute();
      return gameId;
    });
    this.wishlistReviews.delete(reviewToken);
    return id;
  }
  async search(gameId: string, query: string): Promise<{ candidates: IgdbCandidate[] }> {
    const source = await this.source(gameId);
    const escaped = JSON.stringify(query.trim().slice(0, 200));
    const values = z
      .array(candidateSchema)
      .max(20)
      .parse(
        await this.request(
          `search ${escaped}; fields ${IGDB_FIELDS}; where platforms = (${source.platformId}); limit 20;`
        )
      );
    for (const [key, review] of this.reviews)
      if (review.expires < Date.now()) this.reviews.delete(key);
    const candidates: IgdbCandidate[] = [];
    for (const candidate of values) {
      if (
        !candidate.cover ||
        !candidate.platforms.some((platform) => platform.id === source.platformId)
      )
        continue;
      const reviewToken = randomUUID();
      if (this.reviews.size >= 100) this.reviews.delete(this.reviews.keys().next().value!);
      this.reviews.set(reviewToken, {
        gameId,
        candidate: fingerprint(candidate),
        source: source.fingerprint,
        expires: Date.now() + 10 * 60 * 1000,
        providerId: candidate.id,
      });
      candidates.push({
        ...candidate,
        posterUrl: `https://images.igdb.com/igdb/image/upload/t_cover_big/${candidate.cover.image_id}.jpg`,
        reviewToken,
      });
    }
    return { candidates };
  }
  async apply(gameId: string, reviewToken: string): Promise<void> {
    const review = this.reviews.get(reviewToken);
    if (!review || review.gameId !== gameId || review.expires < Date.now())
      throw new Error("The artwork review expired. Search and review the match again.");
    const values = z
      .array(candidateSchema)
      .max(1)
      .parse(
        await this.request(`fields ${IGDB_FIELDS}; where id = ${review.providerId}; limit 1;`)
      );
    const candidate = values[0];
    if (!candidate?.cover || fingerprint(candidate) !== review.candidate)
      throw new Error("The provider match changed. Search and review again.");
    const imageId = candidate.cover.image_id;
    await this.db.transaction().execute(async (tx) => {
      await lockCustomFormats(tx);
      const source = await this.source(gameId, tx);
      if (
        source.fingerprint !== review.source ||
        !candidate.platforms.some((platform) => platform.id === source.platformId)
      )
        throw new Error("The game or its artwork changed. Search and review again.");
      const aliases = await tx
        .selectFrom("external_aliases")
        .select(["identity_id", "value"])
        .where("provider", "=", "igdb")
        .where("namespace", "=", "game")
        .where((eb) =>
          eb.or([eb("identity_id", "=", gameId), eb("value", "=", String(candidate.id))])
        )
        .execute();
      if (
        aliases.some(
          (alias) => alias.identity_id !== gameId || alias.value !== String(candidate.id)
        )
      )
        throw new Error("Conflicting IGDB identity link. Reconcile the existing match first.");
      await new IdentityRepository(tx).setExternalAlias(gameId, {
        provider: "igdb",
        namespace: "game",
        value: String(candidate.id),
      });
      const fields: Record<string, unknown> = {
        poster: `https://images.igdb.com/igdb/image/upload/t_cover_big/${imageId}.jpg`,
        igdbArtwork: {
          id: candidate.id,
          name: candidate.name,
          platforms: candidate.platforms,
          imageId,
          reviewed: true,
        },
        igdbInfo: igdbGameInfo(candidate),
      };
      for (const [field, value] of Object.entries(fields)) {
        const existing = source.metadata.find((row) => row.field === field);
        const row = {
          identity_id: gameId,
          field,
          value: JSON.stringify(value),
          source_provider: "igdb",
          source_id: String(candidate.id),
          fetched_at: new Date().toISOString(),
          confidence: 1,
          locked: 0,
          locked_at: null,
          stale: 0,
        };
        if (existing) {
          const updated = await tx
            .updateTable("metadata_fields")
            .set(row)
            .where("identity_id", "=", gameId)
            .where("field", "=", field)
            .where("value", "=", existing.value)
            .where("fetched_at", "=", existing.fetched_at)
            .where("source_provider", "=", existing.source_provider)
            .where("source_id", existing.source_id === null ? "is" : "=", existing.source_id)
            .where("locked", "=", existing.locked)
            .where("stale", "=", existing.stale)
            .executeTakeFirst();
          if (Number(updated.numUpdatedRows) !== 1)
            throw new Error("Artwork changed concurrently. Search and review again.");
        } else {
          // Concurrent insert conflicts roll back the alias and both artwork fields.
          await tx.insertInto("metadata_fields").values(row).execute();
        }
      }
    });
    this.reviews.delete(reviewToken);
  }
}
