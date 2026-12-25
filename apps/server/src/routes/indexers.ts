import { indexerDomainCoverage } from "../services/indexerCoverage.js";
import { z } from "zod";
import type { AppConfig, SecretBox } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import type { proxyInputSchema } from "@mediarr/contracts/requests/indexers";
import {
  indexerInputSchema,
  indexerUpdateSchema,
  deleteIndexersDefinitionsByIdParamsSchema,
  getIndexersDefinitionsByIdSettingsQuerySchema,
  getIndexersQuerySchema,
  getSearchAttemptsQuerySchema,
  postIndexersTestAllBodySchema,
  postIndexersDefinitionsFetchBodySchema,
  postIndexersByIdTestParamsSchema,
  putIndexersByIdParamsSchema,
  postIndexersDefinitionsImportBodySchema,
  postIndexersDefinitionsByIdTestBodySchema,
} from "@mediarr/contracts/requests/indexers";
import type { Db, IndexersTable } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { parseRelease } from "@mediarr/release-engine";
import {
  DefinitionClient,
  DefinitionStore,
  definitionCompatibility,
  IndexerAdmission,
  FLARESOLVERR_RISK_REQUIRED_MESSAGE,
  FlareSolverrHttp,
  isHttpSolverUrl,
  parseDisabledDomains,
  parseProxyConfig,
  RemoteDefinitionSource,
  serializeDisabledDomains,
  RssClient,
  GetComicsClient,
  SearchPlanner,
  STATIC_INDEXER_CAPABILITIES,
  syncDefinitionSources,
  TorznabClient,
  configuredIndexerRequestTimeout,
  INDEXER_REQUEST_TIMEOUT_SETTING,
  withIndexerRequestTimeout,
  type IndexerClient,
  type IndexerDefinition,
} from "@mediarr/indexers";
import { SafeHttpClient, sanitizeForEgress, type HttpRequester } from "@mediarr/networking";
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { parse as parseYaml } from "yaml";
import { readIndexerBudgetUsage } from "../services/indexerBudgetUsage.js";
import { indexerProvenance } from "../services/indexerProvenance.js";
import { isRoleAuthorized, requireAdmin } from "../plugins/auth.js";
import { hideAdultRef, hidePrivateCorrelation, privacyScope } from "../services/adultScope.js";
import { indexerDependencies } from "../services/sourceDependencies.js";
import { markPreparedAccountUsed, preparedAccount } from "../services/preparedAccounts.js";
import { openColumn, openSettings, sealColumn, sealSettings, SECRET_KEY_RE } from "../services/secret-fields.js";

const RSS_PROTOCOL_SETTING = "mediarrReleaseProtocol";
const WEBSITE_SETTINGS = ["mediarrWebsiteUrl", "mediarrWebsiteRevision"] as const;
function assertWebsiteSettingsReserved(settings: Record<string, unknown> | undefined) {
  if (settings && WEBSITE_SETTINGS.some(key => Object.hasOwn(settings, key)))
    throw new AppError(ErrorCode.VALIDATION_FAILED, "Review indexer website changes through its dedicated website settings", 400);
}
function preserveWebsiteSettings(settings: Record<string, unknown>, existing: string): Record<string, unknown> {
  const stored = JSON.parse(existing) as Record<string, unknown>, result = { ...settings };
  for (const key of WEBSITE_SETTINGS) {
    if (Object.hasOwn(stored, key)) result[key] = stored[key];
    else delete result[key];
  }
  return result;
}

/** Names of a definition's settings that must be stored encrypted and are never sent back. */
function definitionSecrets(definition: IndexerDefinition | null | undefined): RegExp {
  const named = (definition?.settings ?? [])
    .filter((setting) => setting.type === "password")
    .map((setting) => setting.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return named.length ? new RegExp(`${SECRET_KEY_RE.source}|^(?:${named.join("|")})$`, "i") : SECRET_KEY_RE;
}

/** The part of a prepared account a definition asks for; choices keep their own reviewed value. */
function accountSettings(
  definition: IndexerDefinition | null | undefined, settings: Record<string, string>
): Record<string, string> {
  const asked = new Set((definition?.settings ?? [])
    .filter((setting) => ["text", "password", "checkbox"].includes(setting.type)).map((setting) => setting.name));
  return Object.fromEntries(Object.entries(settings).filter(([name]) => asked.has(name)));
}

function withDefinitionSettings(
  settings: Record<string, unknown>, changes: Record<string, string | null> | undefined
): Record<string, unknown> {
  const result = { ...settings };
  for (const [name, value] of Object.entries(changes ?? {})) {
    if (value === null) delete result[name];
    else result[name] = value;
  }
  return result;
}

function settingsWithRequestTimeout(
  settings: Record<string, unknown>, requested: number | null | undefined, existing?: string
): Record<string, unknown> {
  const result = { ...settings };
  if (requested === null) delete result[INDEXER_REQUEST_TIMEOUT_SETTING];
  else if (requested !== undefined) result[INDEXER_REQUEST_TIMEOUT_SETTING] = String(requested);
  else if (!Object.hasOwn(result, INDEXER_REQUEST_TIMEOUT_SETTING) && existing !== undefined) {
    const previous = configuredIndexerRequestTimeout(existing);
    if (previous !== null) result[INDEXER_REQUEST_TIMEOUT_SETTING] = String(previous);
  }
  return result;
}

/**
 * Per-indexer proxy (master TODO 176). FlareSolverr is opt-in per indexer and requires an explicit
 * risk acknowledgement (owner decision 2026-10-28); proxyColumn turns a missing one into a 400.
 */

type ProxyInput = z.infer<typeof proxyInputSchema>;

/**
 * Update is intentionally explicit rather than `indexerInputSchema.partial()`: nullable values mean
 * "clear this optional setting", while an omitted field means "preserve it". In particular API keys
 * are write-only: omission preserves the sealed value and only JSON null deliberately removes it.
 */

function parseCategories(raw: string): number[] {
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value)
      ? value.filter(
          (item): item is number => typeof item === "number" && Number.isInteger(item) && item >= 0
        )
      : [];
  } catch {
    return [];
  }
}

function assertDefinition(protocol: string, definitionId: string | null): void {
  if (protocol === "definition" && !definitionId) {
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.definitionid_is_required_for_definition_5d2ae40e0c"),
      400
    );
  }
}

/** Validates and serializes a proxy input for indexers.proxy; null means no proxy. */
function proxyColumn(proxy: ProxyInput | null | undefined): string | null {
  if (!proxy || proxy.kind === "none") return null;
  if (!isHttpSolverUrl(proxy.url)) {
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.flaresolverr_url_must_be_an_4ba671dfcf"),
      400
    );
  }
  if (proxy.acknowledgeRisk !== true) {
    throw new AppError(ErrorCode.VALIDATION_FAILED, FLARESOLVERR_RISK_REQUIRED_MESSAGE, 400);
  }
  return JSON.stringify({ kind: "flaresolverr", url: proxy.url, acknowledgeRisk: true });
}

function proxyView(
  raw: string | null
): { kind: "none" } | { kind: "flaresolverr"; url: string; acknowledgeRisk: boolean } {
  const proxy = parseProxyConfig(raw);
  if (proxy.kind !== "flaresolverr" || !proxy.url) return { kind: "none" };
  return {
    kind: "flaresolverr",
    url: sanitizeForEgress(proxy.url).value,
    acknowledgeRisk: proxy.acknowledgeRisk === true,
  };
}

function configuredRssProtocol(settings: string, cipher?: SecretBox): "torrent" | "usenet" | null {
  let values: Record<string, unknown>;
  try {
    values = openSettings(settings, cipher);
  } catch {
    throw new AppError(
      ErrorCode.INTERNAL,
      applicationMessage("apiMessage.stored_rss_indexer_settings_could_66d3c48fcf"),
      500
    );
  }
  if (!values || typeof values !== "object" || Array.isArray(values)) {
    throw new AppError(
      ErrorCode.INTERNAL,
      applicationMessage("apiMessage.stored_rss_indexer_settings_are_5c020fd806"),
      500
    );
  }
  if (!Object.hasOwn(values, RSS_PROTOCOL_SETTING)) return null;
  const value = values[RSS_PROTOCOL_SETTING];
  if (value === "torrent" || value === "usenet") return value;
  throw new AppError(
    ErrorCode.INTERNAL,
    applicationMessage("apiMessage.stored_rss_indexer_release_protocol_4032a63348"),
    500
  );
}

function assertReleaseProtocolInput(
  protocol: string,
  releaseProtocol: unknown,
  settings?: Record<string, string>
): void {
  if (settings && Object.hasOwn(settings, RSS_PROTOCOL_SETTING)) {
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.rss_transport_must_use_releaseprotocol_d501d21ceb"),
      400
    );
  }
  if (protocol !== "rss" && releaseProtocol != null) {
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.releaseprotocol_is_only_configurable_for_8b7ca292e4"),
      400
    );
  }
}

function settingsWithRssProtocol(
  settings: Record<string, unknown>,
  protocol: string,
  releaseProtocol: "torrent" | "usenet" | null
): Record<string, unknown> {
  const next = { ...settings };
  delete next[RSS_PROTOCOL_SETTING];
  if (protocol === "rss" && releaseProtocol) next[RSS_PROTOCOL_SETTING] = releaseProtocol;
  return next;
}

export interface IndexerServices {
  planner: SearchPlanner;
  definitionStore: DefinitionStore;
  /** fetches operator-chosen remote definition sources (ADR 0002) */
  definitionHttp?: HttpRequester;
  clientFor: (row: IndexersTable) => Promise<IndexerClient>;
  /**
   * The indexer request path of one configured indexer (proxy and request timeout applied), so a
   * definition test goes out exactly like that indexer's searches do.
   */
  indexerHttpFor?: (row: IndexersTable) => HttpRequester;
  /** The plain indexer transport for a definition test against a URL without an indexer row. */
  indexerHttp?: HttpRequester;
  /** Invalidates a prepared client after its URL/auth/protocol/config changes. */
  invalidate?: (id?: string) => void;
  cipher?: SecretBox;
}

async function configuredReleaseProtocol(
  row: IndexersTable,
  services: IndexerServices
): Promise<"torrent" | "usenet" | "direct" | "unknown"> {
  if (row.protocol === "torznab") return "torrent";
  if (row.protocol === "newznab") return "usenet";
  if (row.protocol === "getcomics") return "direct";
  if (row.protocol === "rss")
    return configuredRssProtocol(row.settings, services.cipher) ?? "unknown";
  if (!row.definition_id) {
    throw new AppError(
      ErrorCode.INTERNAL,
      applicationMessage("apiMessage.configured_indexer_definition_is_missing_e6a665552e"),
      500
    );
  }
  let stored: Awaited<ReturnType<DefinitionStore["get"]>>;
  try {
    stored = await services.definitionStore.get(row.definition_id);
  } catch {
    throw new AppError(
      ErrorCode.INTERNAL,
      applicationMessage("apiMessage.configured_indexer_definition_could_not_619bccb1ac"),
      500
    );
  }
  if (!stored) {
    throw new AppError(
      ErrorCode.INTERNAL,
      applicationMessage("apiMessage.configured_indexer_definition_is_missing_173ebfd933"),
      500
    );
  }
  return stored.definition.protocol;
}

export function createIndexerServices(
  db: Db,
  config: Pick<AppConfig, "allowPrivateHosts"> & {
    /** Test hook: resolver for the FlareSolverr private-address check. */
    flareSolverrLookup?: (hostname: string) => Promise<{ address: string }[]>;
  },
  cipher?: SecretBox,
  clientOverride?: IndexerClient
): IndexerServices {
  const http = new SafeHttpClient({ allowPrivateHosts: config.allowPrivateHosts });
  // Several Prowlarr feeds can share an origin while each reports its own Retry-After.
  const torznabHttp = new SafeHttpClient({
    allowPrivateHosts: config.allowPrivateHosts,
    breakerNeutralStatuses: [429],
    retries: 0,
  });
  // Every call to FlareSolverr starts a whole browser: two at a time is what a home server can
  // spare. It answers 500 for a site it could not open, which says nothing about FlareSolverr.
  const solverHttp = new SafeHttpClient({
    allowPrivateHosts: config.allowPrivateHosts,
    breakerNeutralStatuses: [500],
    maxConcurrencyPerHost: 2,
    retries: 0,
  });
  const definitionStore = new DefinitionStore(db);
  const prepared = new Map<string, IndexerClient>();

  const indexerHttpFor = (row: IndexersTable): HttpRequester => {
    const proxy = parseProxyConfig(row.proxy);
    const transport = row.protocol === "torznab" || row.protocol === "newznab" ? torznabHttp : http;
    // Delegation is bound to the indexer's own host; without acknowledgeRisk GETs stay fail-closed.
    const proxyHttp =
      proxy.kind === "flaresolverr"
        ? new FlareSolverrHttp(transport, proxy.url!, new URL(row.url).host, {
            acknowledgeRisk: proxy.acknowledgeRisk === true,
            targetPolicy: { allowPrivateHosts: config.allowPrivateHosts },
            solver: solverHttp,
            ...(config.flareSolverrLookup ? { lookup: config.flareSolverrLookup } : {}),
          })
        : transport;
    return withIndexerRequestTimeout(proxyHttp, row.settings);
  };

  const clientFor = async (row: IndexersTable): Promise<IndexerClient> => {
    if (clientOverride) return clientOverride;
    const cached = prepared.get(row.id);
    if (cached) return cached;
    const indexerHttp = indexerHttpFor(row);
    let client: IndexerClient;

    if (row.protocol === "definition") {
      if (!row.definition_id)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.indexer_has_no_definition_id_8b3d7072ff"),
          400
        );
      const loaded = await definitionStore.get(row.definition_id);
      if (!loaded)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.definition_missing_or_invalid_66d4da7ae1", {
            apiValue0: `${row.definition_id}`,
          }),
          404
        );
      client = new DefinitionClient(indexerHttp, loaded.definition, {
        indexerId: row.id,
        indexerName: row.name,
        baseUrl: row.url,
        settings: openSettings(row.settings, cipher) as Record<string, string>,
        downloadHttp: withIndexerRequestTimeout(http, row.settings),
      });
    } else if (row.protocol === "getcomics") {
      client = new GetComicsClient(indexerHttp, {
        indexerId: row.id,
        indexerName: row.name,
        url: row.url,
      });
    } else if (row.protocol === "rss") {
      const releaseProtocol = configuredRssProtocol(row.settings, cipher);
      client = new RssClient(indexerHttp, {
        indexerId: row.id,
        indexerName: row.name,
        url: row.url,
        ...(releaseProtocol ? { releaseProtocol } : {}),
      });
    } else {
      client = new TorznabClient(indexerHttp, {
        indexerId: row.id,
        indexerName: row.name,
        url: row.url,
        apiKey: openColumn(row.api_key, cipher),
        protocol: row.protocol,
      });
    }
    prepared.set(row.id, client);
    return client;
  };

  const planner = new SearchPlanner(db, (row) => {
    if (clientOverride) return clientOverride;
    const client = prepared.get(row.id);
    if (!client) throw new Error(`client for indexer ${row.id} not prepared`);
    return client;
  });

  const invalidate = (id?: string): void => {
    if (id) prepared.delete(id);
    else prepared.clear();
  };
  return {
    planner,
    definitionStore,
    definitionHttp: http,
    indexerHttp: http,
    indexerHttpFor,
    clientFor,
    invalidate,
    ...(cipher ? { cipher } : {}),
  };
}

export function registerIndexerRoutes(
  app: FastifyInstance,
  db: Db,
  services: IndexerServices
): void {
  // SN019: per media domain, how many enabled indexers can serve it (counts only, read-only), so
  // Start can flag a release this week that no indexer would search for.
  app.get("/indexers/domain-coverage", { schema: { tags: ["indexers"] } }, async () => ({
    domains: await indexerDomainCoverage(db),
  }));

  // ST043: which indexers came from Prowlarr and what still depends on it. Read-only, admin only.
  app.get("/indexers/provenance", { schema: { tags: ["indexers"] } }, async (req) => {
    requireAdmin(req);
    return indexerProvenance(db);
  });
  app.get("/indexers/budget-usage", { schema: { querystring: z.object({
    offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
    limit: z.coerce.number().int().min(1).max(25).default(25),
  }).strict(), tags: ["indexers"] } }, async req => {
    requireAdmin(req);
    const { offset, limit } = req.query as { offset: number; limit: number };
    return readIndexerBudgetUsage(db, offset, limit);
  });
  async function loadIndexer(id: string): Promise<IndexersTable> {
    const row = await db.selectFrom("indexers").selectAll().where("id", "=", id).executeTakeFirst();
    if (!row)
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.indexer_not_found_2119845031", { apiValue0: `${id}` }),
        404
      );
    return row;
  }

  async function runTest(
    row: IndexersTable
  ): Promise<
    | { ok: true; capabilities: unknown; durationMs: number }
    | { ok: false; message: string; durationMs: number; requiresSearchTest?: true }
  > {
    const started = performance.now();
    try {
      const client = await services.clientFor(row);
      const caps = await client.fetchCapabilities();
      const durationMs = performance.now() - started;
      if (STATIC_INDEXER_CAPABILITIES.some((protocol) => protocol === row.protocol)) {
        return {
          ok: false, requiresSearchTest: true, durationMs: Math.round(durationMs),
          message: "Provider configuration checked. Run a test search to verify the connection.",
        };
      }
      await services.planner.observatory.recordTest(row.id, { ok: true, durationMs });
      return { ok: true, capabilities: caps, durationMs: Math.round(durationMs) };
    } catch (err) {
      const durationMs = performance.now() - started;
      const message = sanitizeForEgress(err instanceof Error ? err.message : String(err)).value;
      const statusCode = (err as { statusCode?: number } | null)?.statusCode;
      await services.planner.observatory.recordTest(row.id, {
        ok: false,
        durationMs,
        ...(statusCode ? { statusCode } : {}),
        error: message,
      });
      return { ok: false, message, durationMs: Math.round(durationMs) };
    }
  }

  app.get(
    "/indexers",
    {
      schema: {
        querystring: getIndexersQuerySchema,
        tags: ["indexers"],
      },
    },
    async (req) => {
      const { state: stateFilter, sort } = req.query as { state: string; sort: string };
      // The solver address is internal configuration: only administrators see it.
      const admin = req.sessionUser
        ? isRoleAuthorized(req.sessionUser.role, "ADMIN_CONFIGURATION")
        : false;
      const rows = await db.selectFrom("indexers").selectAll().orderBy("name").execute();
      const summary = await services.planner.observatory.summarize(rows.map((r) => r.id));
      // Successful-import contribution (master TODO 180): grabs per indexer over the last 30 days,
      // derived from the durable grab ledger, so it cannot drift from what actually imported.
      const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
      const contributionRows = await db
        .selectFrom("grabs")
        .select((eb) => [
          "indexer_id",
          eb.fn.countAll<number>().as("grabs"),
          eb.fn
            .sum<number>(eb.case().when("status", "=", "imported").then(1).else(0).end())
            .as("imported"),
          eb.fn
            .sum<number>(eb.case().when("status", "=", "failed").then(1).else(0).end())
            .as("failed"),
          eb.fn
            .max(
              eb
                .case()
                .when("status", "=", "imported")
                .then(eb.ref("completed_at"))
                .else(null)
                .end()
            )
            .as("lastImportedAt"),
        ])
        .where("indexer_id", "is not", null)
        .where("grabbed_at", ">=", since)
        .groupBy("indexer_id")
        .execute();
      const contribution = new Map(
        contributionRows.map((row) => [
          row.indexer_id!,
          {
            windowDays: 30,
            grabs: Number(row.grabs),
            imported: Number(row.imported ?? 0),
            failed: Number(row.failed ?? 0),
            lastImportedAt: (row.lastImportedAt as string | null) ?? null,
          },
        ])
      );
      const STATE_ORDER: Record<string, number> = {
        failed: 0,
        rate_limited: 1,
        degraded: 2,
        untested: 3,
        disabled: 4,
        healthy: 5,
      };
      const all = await Promise.all(
        rows.map(async (r) => {
          const s = summary.get(r.id);
          const state = r.enabled !== 1 ? "disabled" : (s?.state ?? "untested");
          const releaseProtocol = await configuredReleaseProtocol(r, services);
          // ST052: only a declarative definition states its tracker type; elsewhere it is unknown.
          const privacy =
            r.protocol === "definition" && r.definition_id
              ? ((await services.definitionStore.get(r.definition_id).catch(() => null))?.definition.type ?? null)
              : null;
          return {
            privacy,
            id: r.id,
            name: r.name,
            protocol: r.protocol,
            releaseProtocol,
            url: sanitizeForEgress(r.url).value,
            enabled: r.enabled === 1,
            // ST051: when a temporarily disabled indexer switches itself on again
            reenableAt: r.enabled === 1 ? null : (r.reenable_at ?? null),
            priority: r.priority,
            hasApiKey: r.api_key !== null,
            categories: parseCategories(r.categories),
            disabledDomains: parseDisabledDomains(r.disabled_domains),
            definitionId: r.definition_id,
            requestDelayMs: r.request_delay_ms,
            requestTimeoutMs: configuredIndexerRequestTimeout(r.settings),
            rateLimitPerHour: r.rate_limit_per_hour,
            queryLimitPerDay: r.query_limit_per_day,
            grabLimitPerDay: r.grab_limit_per_day,
            minimumSeeders: r.minimum_seeders,
            seedRatio: r.seed_ratio,
            seedTimeMinutes: r.seed_time_minutes,
            proxy: admin ? proxyView(r.proxy) : { kind: parseProxyConfig(r.proxy).kind },
            state,
            evidenceAt: s?.evidenceAt ?? null,
            lastSuccessAt: s?.lastSuccessAt ?? null,
            lastError: s?.lastError ? sanitizeForEgress(s.lastError).value : null,
            disabledUntil: s?.disabledUntil ?? null,
            // FE071: paused by a failure streak and the automatic retest schedule
            pause: r.enabled === 1 ? (s?.pause ?? null) : null,
            searches24h: s?.searches24h ?? 0,
            failures24h: s?.failures24h ?? 0,
            contribution: contribution.get(r.id) ?? {
              windowDays: 30,
              grabs: 0,
              imported: 0,
              failed: 0,
              lastImportedAt: null,
            },
          };
        })
      );
      const counts: Record<string, number> = {};
      for (const item of all) counts[item.state] = (counts[item.state] ?? 0) + 1;
      const indexers = all
        .filter((i) => stateFilter === "all" || i.state === stateFilter)
        .sort((a, b) => {
          if (sort === "state")
            return (
              (STATE_ORDER[a.state] ?? 9) - (STATE_ORDER[b.state] ?? 9) ||
              a.name.localeCompare(b.name)
            );
          if (sort === "priority") return a.priority - b.priority || a.name.localeCompare(b.name);
          if (sort === "lastSuccess")
            return (
              (b.lastSuccessAt ?? "").localeCompare(a.lastSuccessAt ?? "") ||
              a.name.localeCompare(b.name)
            );
          return a.name.localeCompare(b.name);
        });
      return { indexers, total: rows.length, counts };
    }
  );

  const secretsFor = async (definitionId: string | null): Promise<RegExp> =>
    definitionId
      ? definitionSecrets((await services.definitionStore.get(definitionId).catch(() => null))?.definition)
      : SECRET_KEY_RE;

  app.post(
    "/indexers",
    { schema: { body: indexerInputSchema, tags: ["indexers"] } },
    async (req) => {
      requireAdmin(req);
      const body = req.body as z.infer<typeof indexerInputSchema>;
      assertWebsiteSettingsReserved(body.settings);
      assertDefinition(body.protocol, body.definitionId ?? null);
      assertReleaseProtocolInput(body.protocol, body.releaseProtocol, body.settings);
      const row: IndexersTable = {
        id: randomUUID(),
        name: body.name,
        protocol: body.protocol,
        enabled: body.enabled ? 1 : 0,
        priority: body.priority,
        url: body.url,
        api_key: sealColumn(body.apiKey ?? null, services.cipher),
        categories: JSON.stringify(body.categories),
        disabled_domains: serializeDisabledDomains(body.disabledDomains),
        definition_id: body.definitionId ?? null,
        settings: sealSettings(
          settingsWithRequestTimeout(
            settingsWithRssProtocol(
              withDefinitionSettings(body.settings, body.definitionSettings), body.protocol, body.releaseProtocol ?? null
            ),
            body.requestTimeoutMs
          ),
          services.cipher,
          await secretsFor(body.definitionId ?? null)
        ),
        request_delay_ms: body.requestDelayMs ?? null,
        rate_limit_per_hour: body.rateLimitPerHour ?? null,
        query_limit_per_day: body.queryLimitPerDay ?? null,
        grab_limit_per_day: body.grabLimitPerDay ?? null,
        minimum_seeders: body.minimumSeeders ?? null,
        seed_ratio: body.seedRatio ?? null,
        seed_time_minutes: body.seedTimeMinutes ?? null,
        pack_seed_time_minutes: null,
        proxy: proxyColumn(body.proxy),
        created_at: nowIso(),
        updated_at: nowIso(),
      };
      await db.insertInto("indexers").values(row).execute();
      return { id: row.id };
    }
  );

  // ST005: what depends on this indexer before it is disabled or deleted (read-only).
  app.get("/indexers/:id/dependencies", { schema: { params: putIndexersByIdParamsSchema, tags: ["indexers"] } }, async (req) => {
    requireAdmin(req);
    const { id } = req.params as { id: string };
    const result = await indexerDependencies(db, id, (row) => configuredReleaseProtocol(row, services));
    if (!result) throw new AppError(ErrorCode.NOT_FOUND, "Indexer not found", 404);
    return result;
  });

  app.put(
    "/indexers/:id",
    {
      schema: {
        params: putIndexersByIdParamsSchema,
        body: indexerUpdateSchema,
        tags: ["indexers"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = req.body as z.infer<typeof indexerUpdateSchema>;
      assertWebsiteSettingsReserved(body.settings);
      const existing = await loadIndexer(id);
      if (body.disableForHours !== undefined && body.enabled !== false)
        throw new AppError(ErrorCode.VALIDATION_FAILED, "disableForHours requires enabled: false", 400);
      const protocol = body.protocol ?? existing.protocol;
      const definitionId =
        body.definitionId !== undefined ? body.definitionId : existing.definition_id;
      assertDefinition(protocol, definitionId);
      assertReleaseProtocolInput(protocol, body.releaseProtocol, body.settings);
      // The editor shows the sanitized solver URL; sending that view back keeps the stored URL
      // instead of overwriting it with its redacted form.
      const stored = parseProxyConfig(existing.proxy);
      const submitted =
        body.proxy?.kind === "flaresolverr" &&
        stored.kind === "flaresolverr" &&
        stored.url &&
        body.proxy.url === sanitizeForEgress(stored.url).value
          ? { ...body.proxy, url: stored.url }
          : body.proxy;
      const proxy = submitted !== undefined ? proxyColumn(submitted) : undefined;
      const storedProtocol =
        existing.protocol === "rss"
          ? configuredRssProtocol(existing.settings, services.cipher)
          : null;
      const releaseProtocol =
        body.releaseProtocol !== undefined
          ? body.releaseProtocol
          : protocol === existing.protocol
            ? storedProtocol
            : null;
      const account = body.preparedAccount ? await preparedAccount("indexer", existing.url) : null;
      if (body.preparedAccount && !account)
        throw new AppError(ErrorCode.CONFLICT, "No account is prepared on the server for this indexer, or it expired.", 409);
      const definition = definitionId
        ? (await services.definitionStore.get(definitionId).catch(() => null))?.definition
        : null;
      // Whatever key the old address used must not travel to the new one.
      const apiKey = body.apiKey !== undefined ? body.apiKey
        : account ? (protocol === "torznab" || protocol === "newznab" ? account.settings.apiKey ?? null : null)
          : protocol === "definition" && protocol !== existing.protocol ? null
            : undefined;
      const updateSettings =
        account !== null ||
        body.requestTimeoutMs !== undefined ||
        body.settings !== undefined ||
        body.definitionSettings !== undefined ||
        body.releaseProtocol !== undefined ||
        protocol !== existing.protocol;
      const settings = updateSettings
        ? sealSettings(
            settingsWithRequestTimeout(
              settingsWithRssProtocol(
                withDefinitionSettings(
                  preserveWebsiteSettings(body.settings ?? openSettings(existing.settings, services.cipher), existing.settings),
                  { ...accountSettings(definition, account?.settings ?? {}), ...body.definitionSettings }
                ),
                protocol,
                releaseProtocol
              ),
              body.requestTimeoutMs,
              existing.settings
            ),
            services.cipher,
            definitionSecrets(definition)
          )
        : undefined;
      const updated = await db
        .updateTable("indexers")
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.protocol !== undefined ? { protocol: body.protocol } : {}),
          ...(body.url !== undefined ? { url: body.url } : {}),
          ...(apiKey !== undefined
            ? { api_key: apiKey === null ? null : sealColumn(apiKey, services.cipher) }
            : {}),
          ...(body.enabled !== undefined ? { enabled: body.enabled ? 1 : 0 } : {}),
          // ST051: a hand switch clears any automatic return; "disable for N hours" sets one.
          ...(body.enabled !== undefined
            ? {
                reenable_at:
                  body.enabled === false && body.disableForHours !== undefined
                    ? new Date(Date.now() + body.disableForHours * 3_600_000).toISOString()
                    : null,
              }
            : {}),
          ...(body.priority !== undefined ? { priority: body.priority } : {}),
          ...(body.categories !== undefined ? { categories: JSON.stringify(body.categories) } : {}),
          ...(body.disabledDomains !== undefined
            ? { disabled_domains: serializeDisabledDomains(body.disabledDomains) }
            : {}),
          ...(body.definitionId !== undefined ? { definition_id: body.definitionId } : {}),
          ...(settings !== undefined ? { settings } : {}),
          ...(body.requestDelayMs !== undefined ? { request_delay_ms: body.requestDelayMs } : {}),
          ...(body.rateLimitPerHour !== undefined
            ? { rate_limit_per_hour: body.rateLimitPerHour }
            : {}),
          ...(body.queryLimitPerDay !== undefined
            ? { query_limit_per_day: body.queryLimitPerDay }
            : {}),
          ...(body.grabLimitPerDay !== undefined
            ? { grab_limit_per_day: body.grabLimitPerDay }
            : {}),
          ...(body.minimumSeeders !== undefined ? { minimum_seeders: body.minimumSeeders } : {}),
          ...(body.seedRatio !== undefined ? { seed_ratio: body.seedRatio } : {}),
          ...(body.seedTimeMinutes !== undefined
            ? { seed_time_minutes: body.seedTimeMinutes }
            : {}),
          ...(proxy !== undefined ? { proxy } : {}),
          updated_at: nowIso(),
        })
        .where("id", "=", id)
        .$if(updateSettings, query => query.where("settings", "=", existing.settings))
        .executeTakeFirst();
      if (updateSettings && updated.numUpdatedRows !== 1n)
        throw new AppError(ErrorCode.CONFLICT, "Indexer settings changed during the edit; reload and review again", 409);
      if (account) await markPreparedAccountUsed(account);
      services.invalidate?.(id);
      return { ok: true as const };
    }
  );

  app.delete(
    "/indexers/:id",
    { schema: { params: putIndexersByIdParamsSchema, tags: ["indexers"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      await loadIndexer(id);
      await db.deleteFrom("indexers").where("id", "=", id).execute();
      services.invalidate?.(id);
      return { ok: true as const };
    }
  );

  app.post(
    "/indexers/:id/test",
    { schema: { params: postIndexersByIdTestParamsSchema, tags: ["indexers"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const outcome = await runTest(await loadIndexer(id));
      return outcome.ok
        ? { ok: true as const, capabilities: outcome.capabilities, durationMs: outcome.durationMs }
        : outcome;
    }
  );

  /**
   * ST049: one manual query to this indexer only, through the normal planner (budget admission,
   * health telemetry and pacing apply). Results show the recognised quality and size; nothing is
   * grabbed. A POST, so DENY_ALL refuses it like every other outbound indexer request.
   */
  app.post(
    "/indexers/:id/search-test",
    {
      schema: {
        params: postIndexersByIdTestParamsSchema,
        body: z.object({ q: z.string().trim().min(1).max(200) }).strict(),
        tags: ["indexers"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { q } = req.body as { q: string };
      const row = await loadIndexer(id);
      const started = performance.now();
      let error: string | null = null;
      const result = await services.planner.search(
        { domain: "other", granularity: "item", title: q },
        [row],
        {
          trigger: "interactive", fresh: true, limitPerIndexer: 25, perIndexerDeadlineMs: 30_000,
          onEvent: (event) => {
            if (event.type === "indexer-failed") error = sanitizeForEgress(event.error).value;
          },
        }
      );
      const skipped = result.plan.find((item) => item.indexerId === id)?.skipped ?? null;
      const results = result.groups.slice(0, 25).map((group) => {
        const parsed = parseRelease(group.title);
        return {
          title: sanitizeForEgress(group.title).value,
          sizeBytes: group.sizeBytes,
          seeders: group.bestSeeders,
          publishDate: group.sources[0]?.publishDate ?? null,
          quality: parsed.quality,
        };
      });
      return {
        skipped: skipped ? { reason: sanitizeForEgress(skipped.reason).value, retryAt: skipped.retryAt } : null,
        budgetBlocked: result.budgetBlocked === true,
        complete: result.searchComplete === true,
        error,
        total: result.groups.length,
        results,
        durationMs: Math.round(performance.now() - started),
      };
    }
  );

  app.post(
    "/indexers/test-all",
    { schema: { body: postIndexersTestAllBodySchema, tags: ["indexers"] } },
    async (req) => {
      requireAdmin(req);
      const { concurrency } = (req.body ?? { concurrency: 3 }) as { concurrency: number };
      const rows = await db
        .selectFrom("indexers")
        .selectAll()
        .where("enabled", "=", 1)
        .orderBy("name")
        .execute();
      const results: {
        id: string;
        name: string;
        ok: boolean;
        message?: string;
        requiresSearchTest?: true;
        durationMs: number;
      }[] = [];
      let cursor = 0;
      const worker = async (): Promise<void> => {
        while (cursor < rows.length) {
          const row = rows[cursor++]!;
          const outcome = await runTest(row);
          results.push({
            id: row.id,
            name: row.name,
            ok: outcome.ok,
            ...(outcome.ok ? {} : { message: outcome.message }),
            ...(!outcome.ok && outcome.requiresSearchTest ? { requiresSearchTest: true as const } : {}),
            durationMs: outcome.durationMs,
          });
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, () => worker()));
      results.sort((a, b) => a.name.localeCompare(b.name));
      const skipped = results.filter((result) => result.requiresSearchTest).length;
      return {
        tested: results.length - skipped,
        passed: results.filter((r) => r.ok).length,
        failed: results.filter((r) => !r.ok && !r.requiresSearchTest).length,
        skipped,
        results,
      };
    }
  );

  app.get(
    "/indexers/:id/health",
    { schema: { params: postIndexersByIdTestParamsSchema, tags: ["indexers"] } },
    async (req) => {
      const { id } = req.params as { id: string };
      return sanitizeForEgress(await services.planner.observatory.health(id)).value;
    }
  );

  app.post(
    "/indexers/definitions/import",
    {
      schema: {
        body: postIndexersDefinitionsImportBodySchema,
        tags: ["indexers"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const body = req.body as { yaml: string; sourceUrl?: string };
      const row = await services.definitionStore.import(body.yaml, body.sourceUrl ?? null);
      services.invalidate?.();
      return {
        id: row.id,
        name: row.name,
        valid: row.schema_valid === 1,
        errors: row.validation_errors ? (JSON.parse(row.validation_errors) as string[]) : [],
        sha256: row.sha256,
      };
    }
  );

  // Definition sources (TODO 202/177): list with provenance, fetch from an operator-chosen URL,
  // re-fetch every recorded source, remove. Nothing is bundled (ADR 0002).
  app.get("/indexers/definitions", { schema: { tags: ["indexers"] } }, async (req) => {
    requireAdmin(req);
    const rows = await services.definitionStore.list();
    const used = new Set(
      (
        await db
          .selectFrom("indexers")
          .select("definition_id")
          .where("definition_id", "is not", null)
          .execute()
      ).map((row) => row.definition_id)
    );
    // the compatibility verdict is recomputed against the current runtime, not the stored one
    return rows.map((row) => {
      const compatibility = definitionCompatibility(row.yaml, (text) => parseYaml(text, { maxAliasCount: 20 }));
      return {
        id: row.id,
        name: row.name,
        sourceUrl: row.source_url,
        sha256: row.sha256,
        importedAt: row.imported_at,
        valid: compatibility.status === "ready",
        status: compatibility.status,
        unsupported: compatibility.unsupported,
        errors: compatibility.errors,
        inUse: used.has(row.id),
      };
    });
  });

  /**
   * What a definition asks the operator for: its settings with labels, choices and defaults, and
   * the site's known addresses. With `indexerId` also what that indexer has stored; a secret is
   * only reported as stored.
   */
  app.get(
    "/indexers/definitions/:id/settings",
    {
      schema: {
        params: deleteIndexersDefinitionsByIdParamsSchema,
        querystring: getIndexersDefinitionsByIdSettingsQuerySchema,
        tags: ["indexers"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { indexerId } = req.query as z.infer<typeof getIndexersDefinitionsByIdSettingsQuerySchema>;
      const loaded = await services.definitionStore.get(id);
      if (!loaded) {
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.definition_missing_or_invalid_66d4da7ae1", { apiValue0: id }),
          404
        );
      }
      const indexer = indexerId ? await loadIndexer(indexerId) : null;
      const stored = indexer ? openSettings(indexer.settings, services.cipher) : {};
      const account = indexer ? await preparedAccount("indexer", indexer.url) : null;
      const secret = definitionSecrets(loaded.definition);
      return {
        links: loaded.definition.links,
        login: loaded.definition.login?.method ?? null,
        // names only: which fields an account prepared on the server would fill in
        prepared: Object.keys(accountSettings(loaded.definition, account?.settings ?? {})),
        settings: loaded.definition.settings
          .filter((setting) => setting.type !== "info")
          .map((setting) => {
            const hidden = secret.test(setting.name);
            const value = stored[setting.name];
            return {
              name: setting.name,
              type: hidden && setting.type === "text" ? ("password" as const) : setting.type,
              label: setting.label ?? setting.name,
              options: setting.options ?? null,
              default: setting.default === undefined || hidden ? null : [setting.default].flat().join(","),
              stored: value !== undefined && value !== "",
              value: hidden || value === undefined ? null : String(value as string),
            };
          }),
      };
    }
  );

  /**
   * "Test this definition" (Cardigann compatibility, ADR 0002): one real search through the
   * definition against the operator's own site — an indexer that uses it (its proxy, request
   * timeout and search budget apply) or a URL plus settings. Reports login, every request's HTTP
   * status, rows parsed, the first titles and the selectors that matched nothing. A POST, so
   * DENY_ALL (Observe) refuses it like every other outbound indexer test.
   */
  app.post(
    "/indexers/definitions/:id/test",
    {
      schema: {
        params: deleteIndexersDefinitionsByIdParamsSchema,
        body: postIndexersDefinitionsByIdTestBodySchema,
        tags: ["indexers"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = req.body as { indexerId?: string; url?: string; settings?: Record<string, string>; q?: string };
      const stored = await services.definitionStore.row(id);
      if (!stored) {
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.definition_missing_or_invalid_66d4da7ae1", { apiValue0: id }),
          404
        );
      }
      const compatibility = definitionCompatibility(stored.yaml, (text) => parseYaml(text, { maxAliasCount: 20 }));
      const verdict = {
        definitionId: id,
        status: compatibility.status,
        unsupported: compatibility.unsupported,
        errors: compatibility.errors,
      };
      const notRun = { ran: false as const, skipped: null, login: null, requests: [], rows: 0, releases: 0, titles: [], emptySelectors: [], error: null, durationMs: 0 };
      if (!compatibility.definition) return sanitizeForEgress({ ...verdict, target: null, ...notRun }).value;

      let http: HttpRequester;
      let target: { kind: "indexer"; indexerId: string; name: string } | { kind: "url"; origin: string };
      let config: { indexerId: string; indexerName: string; baseUrl: string; settings: Record<string, string> };
      let row: IndexersTable | null = null;
      if (body.indexerId) {
        row = await loadIndexer(body.indexerId);
        if (row.protocol !== "definition" || row.definition_id !== id) {
          throw new AppError(ErrorCode.VALIDATION_FAILED, "That indexer does not use this definition", 400);
        }
        if (!services.indexerHttpFor) {
          throw new AppError(ErrorCode.VALIDATION_FAILED, "Indexer requests are unavailable", 400);
        }
        http = services.indexerHttpFor(row);
        target = { kind: "indexer", indexerId: row.id, name: row.name };
        config = {
          indexerId: row.id,
          indexerName: row.name,
          baseUrl: row.url,
          settings: openSettings(row.settings, services.cipher) as Record<string, string>,
        };
      } else {
        if (!services.indexerHttp) {
          throw new AppError(ErrorCode.VALIDATION_FAILED, "Indexer requests are unavailable", 400);
        }
        const url = new URL(body.url!);
        http = services.indexerHttp;
        target = { kind: "url", origin: url.origin };
        config = { indexerId: `definition-test:${id}`, indexerName: compatibility.definition.name, baseUrl: url.toString(), settings: body.settings ?? {} };
      }

      let reservationId: string | null = null;
      if (row) {
        const reservation = await new IndexerAdmission(db).reserve("search", row.id);
        if (!reservation.admitted || !reservation.reservationId) {
          return sanitizeForEgress({
            ...verdict, target, ...notRun,
            skipped: { reason: reservation.reason ?? "budget", retryAt: reservation.retryAt },
          }).value;
        }
        reservationId = reservation.reservationId;
      }

      const client = new DefinitionClient(http, compatibility.definition, config);
      const started = performance.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("definition test deadline exceeded")), 60_000);
      let report: Awaited<ReturnType<DefinitionClient["diagnose"]>>;
      try {
        report = await client.diagnose({ mode: "search", q: body.q ?? "" }, controller.signal);
      } catch (error) {
        report = {
          login: { required: Boolean(compatibility.definition.login), ok: null, message: null },
          requests: [], rows: 0, releases: 0, titles: [], emptySelectors: [],
          error: error instanceof Error ? error.message : String(error),
        };
      } finally {
        clearTimeout(timer);
      }
      const durationMs = Math.round(performance.now() - started);
      if (row && reservationId) {
        const failedRequest = report.requests.find((request) => !request.ok);
        await services.planner.observatory
          .completeReservation(row.id, reservationId, "search", {
            ok: report.error === null,
            durationMs,
            resultCount: report.releases,
            ...(failedRequest?.statusCode ? { statusCode: failedRequest.statusCode } : {}),
            ...(report.error ? { error: report.error } : {}),
          })
          .catch(() => undefined);
      }
      return sanitizeForEgress({ ...verdict, target, ran: true as const, skipped: null, ...report, durationMs }).value;
    }
  );

  // ST044: the searchable add-indexer catalogue. Only the definitions already imported into this
  // instance (nothing is fetched here); invalid imports are left out because they cannot be used.
  app.get("/indexers/definitions/catalog", { schema: { tags: ["indexers"] } }, async (req) => {
    requireAdmin(req);
    const rows = await services.definitionStore.list();
    const used = new Set(
      (
        await db
          .selectFrom("indexers")
          .select("definition_id")
          .where("definition_id", "is not", null)
          .execute()
      ).map((row) => row.definition_id)
    );
    const entries = [];
    for (const row of rows) {
      const loaded = await services.definitionStore.get(row.id).catch(() => null);
      if (!loaded) continue;
      const { definition } = loaded;
      entries.push({
        id: definition.id,
        name: definition.name,
        description: definition.description ?? null,
        language: definition.language,
        privacy: definition.type,
        protocol: definition.protocol,
        url: definition.links[0] ?? null,
        needsLogin: (definition.settings ?? []).some((field) => field.type === "password"),
        inUse: used.has(definition.id),
      });
    }
    return sanitizeForEgress({ entries }).value;
  });

  const syncSources = async (urls: string[]) => {
    if (!services.definitionHttp) {
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.definition_fetching_is_unavailable_cf933ff21d"),
        400
      );
    }
    const sources = urls.map((url) => new RemoteDefinitionSource(services.definitionHttp!, url));
    const report = await syncDefinitionSources(services.definitionStore, sources);
    services.invalidate?.();
    return sanitizeForEgress(report).value;
  };

  app.post(
    "/indexers/definitions/fetch",
    {
      schema: {
        body: postIndexersDefinitionsFetchBodySchema,
        tags: ["indexers"],
      },
    },
    async (req) => {
      requireAdmin(req);
      return syncSources([(req.body as { url: string }).url]);
    }
  );

  app.post("/indexers/definitions/refresh", { schema: { tags: ["indexers"] } }, async (req) => {
    requireAdmin(req);
    const urls = [
      ...new Set(
        (await services.definitionStore.list())
          .map((row) => row.source_url)
          .filter((url): url is string => Boolean(url && /^https?:\/\//.test(url)))
      ),
    ];
    return syncSources(urls);
  });

  app.delete(
    "/indexers/definitions/:id",
    { schema: { params: deleteIndexersDefinitionsByIdParamsSchema, tags: ["indexers"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const inUse = await db
        .selectFrom("indexers")
        .select("id")
        .where("definition_id", "=", id)
        .executeTakeFirst();
      if (inUse) {
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.an_indexer_still_uses_this_8e22cef0fb"),
          409
        );
      }
      await services.definitionStore.remove(id);
      services.invalidate?.();
      return { removed: id };
    }
  );

  // D1 (code audit 2026-10-29): the raw federated `GET /search/stream` was removed. It streamed
  // RawRelease sources (download/magnet URLs carrying indexer API keys) and raw indexer errors to
  // every role and had no web caller; `/search/interactive/stream` is the safe, gated replacement.
  app.get(
    "/search/attempts",
    {
      schema: {
        querystring: getSearchAttemptsQuerySchema,
        tags: ["search"],
      },
    },
    async (req) => {
      const q = req.query as { resourceRef?: string; limit: number };
      let query = db.selectFrom("search_attempts").selectAll();
      if (!(await privacyScope(req, db)).adult)
        query = query
          .where(hideAdultRef("search_attempts.resource_ref"))
          .where(hidePrivateCorrelation("search_attempts.correlation_id"));
      if (q.resourceRef) query = query.where("resource_ref", "=", q.resourceRef);
      const rows = await query.orderBy("started_at", "desc").limit(q.limit).execute();
      return {
        attempts: rows.map((r) => ({
          id: r.id,
          intent: JSON.parse(r.intent),
          trigger: r.trigger,
          resourceRef: r.resource_ref,
          representationSlot: r.representation_slot,
          plan: JSON.parse(r.plan),
          dispatched: r.dispatched_count,
          skipped: r.skipped_count,
          results: r.result_count,
          groups: r.group_count,
          durationMs: r.duration_ms,
          outcome: r.outcome,
          startedAt: r.started_at,
        })),
      };
    }
  );
}
