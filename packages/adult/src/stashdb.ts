import { z } from "zod";
import type { HttpRequester } from "@mediarr/networking";

/**
 * StashDB (stash-box GraphQL) client for the optional adult domain (TODO 258, owner decision
 * 2026-10-28). The owner's API key travels only in the `ApiKey` header; it never appears in an
 * error, a log line or a returned value. Responses are size- and schema-bounded, and errors carry
 * no search terms. Requests go through the shared SafeHttpClient (public hosts only).
 */
export const STASHDB_ENDPOINT = "https://stashdb.org/graphql";
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 15_000;

export class StashDbError extends Error {
  constructor(
    message: string,
    readonly kind: "unauthorized" | "rate_limited" | "unavailable" | "invalid_response" | "not_configured",
    readonly retryAfterSeconds: number | null = null
  ) {
    super(message);
    this.name = "StashDbError";
  }
}

const studioSchema = z.object({
  id: z.string(),
  name: z.string(),
  parent: z.object({ id: z.string(), name: z.string() }).nullable().optional(),
  images: z.array(z.object({ url: z.string() })).optional(),
  urls: z.array(z.object({ url: z.string() })).optional(),
});
const performerSchema = z.object({
  id: z.string(),
  name: z.string(),
  disambiguation: z.string().nullable().optional(),
  aliases: z.array(z.string()).optional(),
  gender: z.string().nullable().optional(),
  images: z.array(z.object({ url: z.string() })).optional(),
});
const sceneSchema = z.object({
  id: z.string(),
  title: z.string().nullable(),
  details: z.string().nullable().optional(),
  release_date: z.string().nullable().optional(),
  date: z.string().nullable().optional(),
  duration: z.number().int().nullable().optional(),
  code: z.string().nullable().optional(),
  studio: studioSchema.pick({ id: true, name: true, parent: true }).nullable().optional(),
  images: z.array(z.object({ url: z.string() })).optional(),
  performers: z
    .array(z.object({ as: z.string().nullable().optional(), performer: performerSchema }))
    .optional(),
});

export type StashStudio = z.infer<typeof studioSchema>;
export type StashPerformer = z.infer<typeof performerSchema>;
export type StashScene = z.infer<typeof sceneSchema>;

const STUDIO = "id name parent { id name } images { url } urls { url }";
const PERFORMER = "id name disambiguation aliases gender images { url }";
const SCENE = `id title details release_date date duration code studio { id name parent { id name } } images { url } performers { as performer { ${PERFORMER} } }`;

export class StashDbClient {
  constructor(
    private readonly http: HttpRequester,
    private readonly apiKey: () => Promise<string | null>,
    private readonly endpoint = STASHDB_ENDPOINT
  ) {}

  async #query<T>(query: string, variables: Record<string, unknown>, data: z.ZodType<T>): Promise<T> {
    const key = (await this.apiKey())?.trim();
    if (!key) throw new StashDbError("No StashDB API key is configured", "not_configured");
    let res;
    try {
      res = await this.http.request(this.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", ApiKey: key },
        body: JSON.stringify({ query, variables }),
        timeoutMs: TIMEOUT_MS,
        maxResponseBytes: MAX_RESPONSE_BYTES,
      });
    } catch (error) {
      const status = (error as { statusCode?: unknown }).statusCode;
      const retry = (error as { retryAfter?: unknown }).retryAfter;
      if (status === 401 || status === 403)
        throw new StashDbError("StashDB rejected the API key", "unauthorized");
      if (status === 429)
        throw new StashDbError(
          "StashDB rate limit reached",
          "rate_limited",
          typeof retry === "number" ? retry : null
        );
      throw new StashDbError(
        `StashDB is unavailable${typeof status === "number" ? ` (HTTP ${status})` : ""}`,
        "unavailable"
      );
    }
    if (res.statusCode === 401 || res.statusCode === 403)
      throw new StashDbError("StashDB rejected the API key", "unauthorized");
    if (res.statusCode === 429) throw new StashDbError("StashDB rate limit reached", "rate_limited");
    if (res.statusCode !== 200) throw new StashDbError(`StashDB is unavailable (HTTP ${res.statusCode})`, "unavailable");
    let body: unknown;
    try {
      body = res.json();
    } catch {
      throw new StashDbError("StashDB returned a malformed response", "invalid_response");
    }
    const envelope = z
      .object({ data: z.unknown().optional(), errors: z.array(z.object({ message: z.string() })).optional() })
      .safeParse(body);
    if (!envelope.success) throw new StashDbError("StashDB returned a malformed response", "invalid_response");
    if (envelope.data.errors?.length) {
      const unauthorized = envelope.data.errors.some((e) => /unauthori[sz]ed|not authorized|api key/i.test(e.message));
      // GraphQL messages may echo inputs: never pass them on.
      throw new StashDbError(
        unauthorized ? "StashDB rejected the API key" : "StashDB could not answer the query",
        unauthorized ? "unauthorized" : "invalid_response"
      );
    }
    const parsed = data.safeParse(envelope.data.data);
    if (!parsed.success) throw new StashDbError("StashDB returned an unexpected response", "invalid_response");
    return parsed.data;
  }

  /** `me` — proves the key works; returns only the account name. */
  async testKey(): Promise<{ name: string }> {
    const data = await this.#query(
      "query { me { name } }",
      {},
      z.object({ me: z.object({ name: z.string() }).nullable() })
    );
    if (!data.me) throw new StashDbError("StashDB rejected the API key", "unauthorized");
    return { name: data.me.name };
  }

  async searchScenes(term: string, limit = 25): Promise<StashScene[]> {
    const data = await this.#query(
      `query($term: String!, $limit: Int) { searchScenes(term: $term, per_page: $limit) { scenes { ${SCENE} } } }`,
      { term: term.slice(0, 200), limit: Math.min(Math.max(limit, 1), 40) },
      z.object({ searchScenes: z.object({ scenes: z.array(sceneSchema) }) })
    );
    return data.searchScenes.scenes;
  }

  async searchPerformers(term: string, limit = 25): Promise<StashPerformer[]> {
    const data = await this.#query(
      `query($term: String!, $limit: Int) { searchPerformers(term: $term, per_page: $limit) { performers { ${PERFORMER} } } }`,
      { term: term.slice(0, 200), limit: Math.min(Math.max(limit, 1), 40) },
      z.object({ searchPerformers: z.object({ performers: z.array(performerSchema) }) })
    );
    return data.searchPerformers.performers;
  }

  async searchStudios(term: string, limit = 25): Promise<StashStudio[]> {
    const data = await this.#query(
      `query($term: String!, $limit: Int) { searchStudio(term: $term, limit: $limit) { ${STUDIO} } }`,
      { term: term.slice(0, 200), limit: Math.min(Math.max(limit, 1), 40) },
      z.object({ searchStudio: z.array(studioSchema) })
    );
    return data.searchStudio;
  }

  async findScene(id: string): Promise<StashScene | null> {
    const data = await this.#query(
      `query($id: ID!) { findScene(id: $id) { ${SCENE} } }`,
      { id },
      z.object({ findScene: sceneSchema.nullable() })
    );
    return data.findScene;
  }

  /** A studio's or performer's scenes, newest release first (monitoring). */
  async scenesOf(
    filter: { studioId: string } | { performerId: string },
    page = 1,
    perPage = 40
  ): Promise<{ count: number; scenes: StashScene[] }> {
    const input: Record<string, unknown> = {
      sort: "DATE",
      direction: "DESC",
      page: Math.max(page, 1),
      per_page: Math.min(Math.max(perPage, 1), 100),
      ...("studioId" in filter
        ? { studios: { value: [filter.studioId], modifier: "INCLUDES" } }
        : { performers: { value: [filter.performerId], modifier: "INCLUDES" } }),
    };
    const data = await this.#query(
      `query($input: SceneQueryInput!) { queryScenes(input: $input) { count scenes { ${SCENE} } } }`,
      { input },
      z.object({ queryScenes: z.object({ count: z.number().int(), scenes: z.array(sceneSchema) }) })
    );
    return data.queryScenes;
  }
}

/** The release date of a StashDB scene (`release_date`, falling back to the deprecated `date`). */
export function stashSceneDate(scene: StashScene): string | null {
  const value = scene.release_date ?? scene.date ?? null;
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}
