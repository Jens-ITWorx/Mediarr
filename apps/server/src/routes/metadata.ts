import { AppError, ErrorCode, isPartialCalendarDate } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  deleteLibraryByDomainByIdMetadataLocksByFieldParamsSchema,
  putMetadataArtworkCredentialsByKeyBodySchema,
  getMetadataByIdFieldsByFieldParamsSchema,
  requestSchema_11576f04af,
  putMetadataProvidersByKeyCredentialsParamsSchema,
  putLibraryByDomainByIdMetadataBodySchema,
  requestSchema_6e433fa56a,
  putLibraryByDomainByIdMetadataBodySchema_5e11,
  putMetadataAnimeMappingsBodySchema,
  putMetadataArtworkCredentialsByKeyParamsSchema,
  putMetadataByIdFieldsByFieldBodySchema,
  putMetadataProvidersByKeyCredentialsBodySchema,
} from "@mediarr/contracts/requests/metadata";
import { nowIso, type Db } from "@mediarr/database";
import {
  getLibraryMetadata,
  LibraryMetadataError,
  MANUAL_PROVIDER,
  MetadataRepository,
  saveLibraryMetadata,
  unlockLibraryMetadata,
  withLibraryMetadataWrite,
  type LibraryMetadataDomain,
} from "@mediarr/domain";
import { PROVIDER_DESCRIPTORS, ProviderHealthStore, REDACTED_SECRET } from "@mediarr/metadata";
import { sanitizeForEgress } from "@mediarr/networking";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { adultNotFound, isAdultIdentity } from "../services/adultScope.js";
import { animeMappingSource, DEFAULT_ANIME_MAPPING_SOURCE } from "../services/animeIdMappings.js";
import {
  editMusicAlbumMetadata,
  readMusicAlbumMetadataView,
} from "../services/musicAlbumMetadata.js";
import type { Runtime } from "../services/runtime.js";
import { providerOrderBody, readProviderOrder, saveProviderOrder } from "../services/providerOrder.js";

/**
 * Metadata foundation API (M24): the Integration-Center-ready provider contract (descriptors,
 * machine-readable usage/licensing, credential state, governance utilization, health) plus
 * runtime credential configuration and manual field control (set + lock, unlock, candidates).
 * Manual locks are the user's override — a locked field is never overwritten by a refresh.
 * Credentials are redacted on read and merged on write; a raw key is never returned again.
 */
export function registerMetadataRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  const metadata = new MetadataRepository(db);
  const health = new ProviderHealthStore(db);
  const credentials = runtime.metadataCredentials;

  const itemParams = requestSchema_6e433fa56a;
  const revision = requestSchema_11576f04af;
  const mapError = (error: unknown): never => {
    if (error instanceof LibraryMetadataError)
      throw new AppError(
        error.statusCode === 404
          ? ErrorCode.NOT_FOUND
          : error.statusCode === 409
            ? ErrorCode.CONFLICT
            : ErrorCode.VALIDATION_FAILED,
        error.message,
        error.statusCode
      );
    throw error;
  };

  app.get(
    "/library/:domain/:id/metadata",
    { schema: { params: itemParams, tags: ["metadata"] } },
    async (req) => {
      const { domain, id } = req.params as { domain: LibraryMetadataDomain; id: string };
      try {
        if (domain === "album")
          return await readMusicAlbumMetadataView(db, runtime, {
            albumId: id,
            actorUserId: req.sessionUser!.id,
          });
        return await getLibraryMetadata(db, domain, id);
      } catch (error) {
        mapError(error);
      }
    }
  );
  app.put(
    "/library/:domain/:id/metadata",
    {
      schema: {
        params: itemParams,
        body: z
          .object({
            expectedRevision: revision,
            changes: z
              .object({
                title: putLibraryByDomainByIdMetadataBodySchema,
                year: putLibraryByDomainByIdMetadataBodySchema_5e11,
                firstReleaseDate: z
                  .string()
                  .max(10)
                  .refine(isPartialCalendarDate)
                  .nullable()
                  .optional(),
              })
              .strict()
              .refine(
                (value) =>
                  value.title !== undefined ||
                  value.year !== undefined ||
                  value.firstReleaseDate !== undefined
              ),
          })
          .strict(),
        tags: ["metadata"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { domain, id } = req.params as { domain: LibraryMetadataDomain; id: string };
      const body = req.body as {
        expectedRevision: string;
        changes: { title?: string; year?: number | null; firstReleaseDate?: string | null };
      };
      try {
        if (domain === "album")
          return await editMusicAlbumMetadata(db, runtime, {
            albumId: id,
            actorUserId: actor.id,
            correlationId: req.id,
            change: { ...body, action: "save" },
          });
        return await saveLibraryMetadata(db, domain, id, body.expectedRevision, body.changes);
      } catch (error) {
        mapError(error);
      }
    }
  );
  app.delete(
    "/library/:domain/:id/metadata/locks/:field",
    {
      schema: {
        params: itemParams.extend({
          field: deleteLibraryByDomainByIdMetadataLocksByFieldParamsSchema,
        }),
        body: z.object({ expectedRevision: revision }).strict(),
        tags: ["metadata"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { domain, id, field } = req.params as {
        domain: LibraryMetadataDomain;
        id: string;
        field: "title" | "year" | "firstReleaseDate";
      };
      try {
        if (domain === "album")
          return await editMusicAlbumMetadata(db, runtime, {
            albumId: id,
            actorUserId: actor.id,
            correlationId: req.id,
            change: { ...(req.body as object), action: "unlock", field },
          });
        return await unlockLibraryMetadata(
          db,
          domain,
          id,
          (req.body as { expectedRevision: string }).expectedRevision,
          field
        );
      } catch (error) {
        mapError(error);
      }
    }
  );

  /**
   * Provider descriptors + machine-readable usage/licensing + credential state + live governance
   * utilization + health. This is the contract the Integration Center renders (name, configured,
   * capabilities/domains, health, credential state, attribution/usage notice, request-budget +
   * foreground/background utilization, last success/error, breaker/backoff state).
   */
  // Anime identity mapping source (TODO 350): off until the owner enables it.
  app.get("/metadata/anime-mappings", { schema: { tags: ["metadata"] } }, async (req) => {
    requireAdmin(req);
    const source = await animeMappingSource(db);
    const count = await db
      .selectFrom("anime_id_mappings")
      .select((eb) => [eb.fn.countAll<number>().as("rows"), eb.fn.max("synced_at").as("syncedAt")])
      .executeTakeFirst();
    return {
      enabled: source !== null,
      source,
      defaultSource: DEFAULT_ANIME_MAPPING_SOURCE,
      rows: Number(count?.rows ?? 0),
      syncedAt: count?.syncedAt ?? null,
    };
  });
  app.put(
    "/metadata/anime-mappings",
    {
      schema: {
        body: putMetadataAnimeMappingsBodySchema,
        tags: ["metadata"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const body = req.body as { enabled: boolean; source?: string };
      const value = body.enabled ? (body.source ?? DEFAULT_ANIME_MAPPING_SOURCE) : "";
      await db.transaction().execute(async (trx) => {
        if (!(await runtime.authorizeDatabaseMutation(trx, "metadata.anime-mappings")))
          throw new AppError(
            ErrorCode.EFFECT_DENIED,
            applicationMessage("apiMessage.settings_changes_are_disabled_in_3eefe19a34"),
            503
          );
        await trx
          .insertInto("app_settings")
          .values({ key: "anime.idMappings.source", value, updated_at: nowIso() })
          .onConflict((conflict) =>
            conflict.column("key").doUpdateSet({ value, updated_at: nowIso() })
          )
          .execute();
      });
      if (body.enabled)
        await runtime.engine.enqueue("anime.id-mappings", null, {
          idempotencyKey: "anime-id-mappings",
        });
      return { enabled: body.enabled, source: value || null };
    }
  );

  /**
   * ST071: which metadata fields each provider has actually supplied in this library (current
   * values and offered alternatives). Field names only — no titles, values or counts — and cached
   * for five minutes because metadata_fields has no provider index.
   */
  let suppliedCache: { at: number; value: Record<string, string[]> } | null = null;
  app.get("/metadata/providers/fields", { schema: { tags: ["metadata"] } }, async (req) => {
    requireAdmin(req);
    if (suppliedCache && Date.now() - suppliedCache.at < 5 * 60_000) return { fields: suppliedCache.value };
    const [current, offered] = await Promise.all([
      db.selectFrom("metadata_fields").select(["source_provider", "field"]).distinct().execute(),
      db.selectFrom("metadata_field_candidates").select(["source_provider", "field"]).distinct().execute(),
    ]);
    const byProvider: Record<string, Set<string>> = {};
    for (const row of [...current, ...offered]) {
      if (!Object.hasOwn(PROVIDER_DESCRIPTORS, row.source_provider)) continue;
      (byProvider[row.source_provider] ??= new Set()).add(row.field);
    }
    const value = Object.fromEntries(
      Object.entries(byProvider).map(([provider, fields]) => [provider, [...fields].sort().slice(0, 100)])
    );
    suppliedCache = { at: Date.now(), value };
    return { fields: value };
  });

  app.get("/metadata/providers", { schema: { tags: ["metadata"] } }, async () => {
    const healthRows = await health.list();
    const healthByKey = new Map(healthRows.map((h) => [h.provider, h]));
    // cache effectiveness per provider: total durable entries + how many are still fresh
    const nowIso = new Date().toISOString();
    const cacheRows = await db
      .selectFrom("metadata_cache")
      .select((eb) => [
        "provider",
        eb.fn.countAll<number>().as("entries"),
        eb.fn
          .sum<number>(eb.case().when("expires_at", ">", nowIso).then(1).else(0).end())
          .as("fresh"),
      ])
      .groupBy("provider")
      .execute();
    const cacheByKey = new Map(
      cacheRows.map((c) => [
        c.provider,
        { entries: Number(c.entries), fresh: Number(c.fresh ?? 0) },
      ])
    );
    const providers = await Promise.all(
      Object.values(PROVIDER_DESCRIPTORS).map(async (d) => {
        const credentialStatus = await credentials.status(d.key, [
          ...d.credentialKeys,
          ...(d.optionalCredentialKeys ?? []),
        ]);
        const configured = await credentials.isConfigured(d.key, d.credentialKeys);
        return {
          key: d.key,
          displayName: d.displayName,
          domains: d.domains,
          homepage: d.homepage,
          attribution: d.attribution,
          usage: d.usage, // machine-readable: access/attribution/commercial/caching/velocity/terms/notice
          credentialKeys: d.credentialKeys,
          optionalCredentialKeys: d.optionalCredentialKeys ?? [],
          requiresCredential: d.usage.access === "requires-own-credential",
          credentialConfigured: configured,
          credentialStatus, // per-key: configured + source (store|env|null), no values
          enabledByDefault: d.enabledByDefault,
          enabled: d.credentialKeys.length === 0 ? d.enabledByDefault : configured,
          ratePolicy: d.ratePolicy,
          governance: runtime.metadataGovernor.stats(d.key),
          cache: cacheByKey.get(d.key) ?? { entries: 0, fresh: 0 },
          // Read-time defense covers legacy rows written before the central persistence boundary.
          health: sanitizeForEgress(healthByKey.get(d.key) ?? null).value,
        };
      })
    );
    return { providers };
  });

  /**
   * ST070: empty the durable metadata cache of one provider. Only Mediarr's own cached provider
   * answers are removed (also the stale ones used as a fallback during an outage); the next lookups
   * fetch again within the provider's normal budget. A POST, so DENY_ALL refuses it.
   */
  app.post(
    "/metadata/providers/:key/cache/clear",
    { schema: { params: z.object({ key: z.string().min(1).max(64) }), tags: ["metadata"] } },
    async (req) => {
      requireAdmin(req);
      const { key } = req.params as { key: string };
      if (!Object.hasOwn(PROVIDER_DESCRIPTORS, key))
        throw new AppError(ErrorCode.NOT_FOUND, "Unknown metadata provider", 404);
      let removed = 0;
      await db.transaction().execute(async (trx) => {
        if (!(await runtime.authorizeDatabaseMutation(trx, "metadata.cache-clear")))
          throw new AppError(ErrorCode.EFFECT_DENIED, applicationMessage("apiMessage.metadata_changes_disabled"), 503);
        const result = await trx.deleteFrom("metadata_cache").where("provider", "=", key).executeTakeFirst();
        removed = Number(result.numDeletedRows ?? 0);
      });
      return { provider: key, removed };
    }
  );

  /** ST067: fallback order of providers per domain (only the providers each path already uses). */
  app.get("/metadata/provider-order", { schema: { tags: ["metadata"] } }, async () => readProviderOrder(db));
  app.put("/metadata/provider-order", { schema: { body: providerOrderBody, tags: ["metadata"] } }, async (req) => {
    requireAdmin(req);
    return saveProviderOrder(db, req.body as z.infer<typeof providerOrderBody>, async (trx) => {
      if (!(await runtime.authorizeDatabaseMutation(trx, "metadata.provider-order")))
        throw new AppError(ErrorCode.EFFECT_DENIED, applicationMessage("apiMessage.metadata_changes_disabled"), 503);
    });
  });

  app.get("/metadata/providers/health", { schema: { tags: ["metadata"] } }, async () => ({
    providers: await health.list(),
  }));

  /**
   * Configure a keyed provider's credential(s) at runtime (Integration Center). Values are stored,
   * redacted on read, and merged on write — posting REDACTED_SECRET for a key keeps the stored
   * value; blank fields preserve stored values. Removal uses the separate delete action.
   */
  app.put(
    "/metadata/providers/:key/credentials",
    {
      schema: {
        params: putMetadataProvidersByKeyCredentialsParamsSchema,
        body: putMetadataProvidersByKeyCredentialsBodySchema,
        tags: ["metadata"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { key } = req.params as { key: string };
      const descriptor = PROVIDER_DESCRIPTORS[key];
      if (!descriptor)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.unknown_provider_d79454e936", { apiValue0: `${key}` }),
          404
        );
      const { secrets } = req.body as { secrets: Record<string, string> };
      if ((key === "tvdb" || key === "letterboxd") && !runtime.secretBox)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.credential_encryption_is_unavailable_cbb91de2b0"),
          503
        );
      // only accept keys this provider actually declares
      const allowed = Object.fromEntries(
        Object.entries(secrets).filter(
          ([k, value]) =>
            [...descriptor.credentialKeys, ...(descriptor.optionalCredentialKeys ?? [])].includes(
              k
            ) && value.trim().length > 0
        )
      );
      await credentials.set(key, allowed);
      return {
        ok: true as const,
        credentialStatus: await credentials.status(key, [
          ...descriptor.credentialKeys,
          ...(descriptor.optionalCredentialKeys ?? []),
        ]),
        // echo redacted so a UI can confirm configuration without ever seeing the value
        secrets: Object.fromEntries(
          [...descriptor.credentialKeys, ...(descriptor.optionalCredentialKeys ?? [])].map((k) => [
            k,
            REDACTED_SECRET,
          ])
        ),
      };
    }
  );

  /** Artwork setup remains available in Observe; only credential state and read-only enrichment. */
  app.put(
    "/metadata/artwork-credentials/:key",
    {
      schema: {
        params: putMetadataArtworkCredentialsByKeyParamsSchema,
        body: putMetadataArtworkCredentialsByKeyBodySchema,
        tags: ["metadata"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { key } = req.params as { key: "tmdb" | "tvdb" | "comicvine" };
      const descriptor = PROVIDER_DESCRIPTORS[key]!;
      const { secrets } = req.body as { secrets: Record<string, string> };
      if (
        !Object.keys(secrets).length ||
        Object.keys(secrets).some(
          (name) =>
            ![...descriptor.credentialKeys, ...(descriptor.optionalCredentialKeys ?? [])].includes(
              name
            )
        )
      ) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.only_this_artwork_provider_s_097b558943"),
          400
        );
      }
      if (!runtime.secretBox)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.credential_encryption_is_unavailable_cbb91de2b0"),
          503
        );
      await credentials.set(
        key,
        Object.fromEntries(Object.entries(secrets).filter(([, value]) => value.trim().length > 0))
      );
      const jobId =
        key !== "comicvine" && (await credentials.isConfigured(key, descriptor.credentialKeys))
          ? await runtime.engine.enqueue(
              "library.enrich-sweep",
              { retryFailed: true },
              {
                idempotencyKey: "artwork-credentials:enrich-sweep",
                correlationId: req.id,
                workload: "enrichment",
              }
            )
          : null;
      return {
        ok: true as const,
        credentialStatus: await credentials.status(key, [
          ...descriptor.credentialKeys,
          ...(descriptor.optionalCredentialKeys ?? []),
        ]),
        secrets: Object.fromEntries(
          [...descriptor.credentialKeys, ...(descriptor.optionalCredentialKeys ?? [])].map(
            (name) => [name, REDACTED_SECRET]
          )
        ),
        jobId,
      };
    }
  );

  /** Remove a provider's stored credentials (an env fallback, if any, still applies). */
  app.delete(
    "/metadata/providers/:key/credentials",
    { schema: { params: putMetadataProvidersByKeyCredentialsParamsSchema, tags: ["metadata"] } },
    async (req) => {
      requireAdmin(req);
      const { key } = req.params as { key: string };
      const descriptor = PROVIDER_DESCRIPTORS[key];
      if (!descriptor)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.unknown_provider_d79454e936", { apiValue0: `${key}` }),
          404
        );
      await credentials.clear(key);
      return {
        ok: true as const,
        credentialStatus: await credentials.status(key, [
          ...descriptor.credentialKeys,
          ...(descriptor.optionalCredentialKeys ?? []),
        ]),
      };
    }
  );

  app.get(
    "/metadata/:id/fields/:field",
    { schema: { params: getMetadataByIdFieldsByFieldParamsSchema, tags: ["metadata"] } },
    async (req) => {
      const { id, field } = req.params as { id: string; field: string };
      // adult metadata is read and edited only through the gated /adult routes
      if (await isAdultIdentity(db, id)) throw adultNotFound();
      const resolved = await metadata.getField(id, field);
      const candidates = await metadata.getCandidates(id, field);
      return { field: resolved, candidates };
    }
  );

  /** Manually set + LOCK a field (user override; a provider refresh will not touch it). */
  app.put(
    "/metadata/:id/fields/:field",
    {
      schema: {
        params: getMetadataByIdFieldsByFieldParamsSchema,
        body: putMetadataByIdFieldsByFieldBodySchema,
        tags: ["metadata"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id, field } = req.params as { id: string; field: string };
      const { value } = req.body as { value: unknown };
      const exists = await db
        .selectFrom("media_identities")
        .select(["id", "kind"])
        .where("id", "=", id)
        .executeTakeFirst();
      if (!exists)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.identity_not_found_72ebeb84f9"),
          404
        );
      // adult metadata is edited only through the gated /adult routes, even inside the scope
      if (exists.kind.startsWith("adult-")) throw adultNotFound();
      // manual provider set: MetadataRepository locks the field on manual writes
      try {
        if (field === "title" || field === "year" || field === "firstReleaseDate") {
          await withLibraryMetadataWrite(db, id, async (trx, domain) => {
            if (domain === "album")
              throw new AppError(
                ErrorCode.CONFLICT,
                applicationMessage("apiMessage.use_the_reviewed_album_metadata_2dd3008aa0"),
                409
              );
            await new MetadataRepository(trx).setField(id, field, value, {
              provider: MANUAL_PROVIDER,
            });
          });
        } else await metadata.setField(id, field, value, { provider: MANUAL_PROVIDER });
      } catch (error) {
        mapError(error);
      }
      return { ok: true as const, locked: true };
    }
  );

  /** Release a manual lock so provider refreshes may update the field again. */
  app.delete(
    "/metadata/:id/fields/:field/lock",
    { schema: { params: getMetadataByIdFieldsByFieldParamsSchema, tags: ["metadata"] } },
    async (req) => {
      requireAdmin(req);
      const { id, field } = req.params as { id: string; field: string };
      if (await isAdultIdentity(db, id)) throw adultNotFound();
      if (field === "title" || field === "year" || field === "firstReleaseDate") {
        await withLibraryMetadataWrite(db, id, async (trx, domain) => {
          if (domain === "album")
            throw new AppError(
              ErrorCode.CONFLICT,
              applicationMessage("apiMessage.use_the_reviewed_album_metadata_2dd3008aa0"),
              409
            );
          await new MetadataRepository(trx).unlockField(id, field);
        });
      } else await metadata.unlockField(id, field);
      return { ok: true as const };
    }
  );
}
