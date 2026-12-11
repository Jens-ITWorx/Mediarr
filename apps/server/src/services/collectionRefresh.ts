import type { Db } from "@mediarr/database";
import {
  IdentityRepository,
  MediaCollectionConflictError,
  MediaCollectionRepository,
  MetadataRepository,
  MovieRepository,
} from "@mediarr/domain";
import type { MetadataOrchestrator, RefreshReport } from "@mediarr/metadata";

interface CollectionPart {
  providerId: string;
  title: string;
  year: number | null;
}

function parseParts(value: unknown): CollectionPart[] {
  if (!Array.isArray(value)) throw new Error("collection provider returned no usable membership details");
  const seen = new Set<string>();
  return value.map((part, index) => {
    if (!part || typeof part !== "object" || Array.isArray(part)) {
      throw new Error(`collection provider returned malformed member ${index + 1}`);
    }
    const row = part as Record<string, unknown>;
    const providerId = typeof row.providerId === "string" ? row.providerId.trim() : "";
    const title = typeof row.title === "string" ? row.title.trim() : "";
    const year =
      row.year === null || row.year === undefined
        ? null
        : typeof row.year === "number"
          ? row.year
          : Number.NaN;
    if (!/^\d+$/.test(providerId) || providerId === "0" || providerId.length > 32) {
      throw new Error(`collection provider returned an invalid member id at position ${index + 1}`);
    }
    if (!title || title.length > 300 || title.includes("\0")) {
      throw new Error(`collection provider returned no usable title for member ${providerId}`);
    }
    if (year !== null && (!Number.isInteger(year) || year < 1000 || year > 9999)) {
      throw new Error(`collection provider returned an invalid year for member ${providerId}`);
    }
    if (seen.has(providerId)) throw new Error(`collection provider returned duplicate member ${providerId}`);
    seen.add(providerId);
    return { providerId, title, year };
  });
}

/**
 * A metadata provider is queried outside the short canonical transaction. If a user changes the
 * collection while that request is in flight, the orchestrator can already have written aliases
 * and fields for the old lookup. Reassert the aggregate-owned alias and leave those provider
 * fields stale so a later refresh cannot accidentally use the abandoned reference as truth.
 */
async function repairAfterRefreshConflict(db: Db, collectionId: string): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const collections = new MediaCollectionRepository(trx);
    const current = await collections.get(collectionId);
    if (!current) return;

    await trx
      .deleteFrom("external_aliases")
      .where("identity_id", "=", current.identityId)
      .where("namespace", "=", "collection")
      .execute();
    if (current.provider && current.externalRef) {
      await new IdentityRepository(trx).setExternalAlias(current.identityId, {
        provider: current.provider,
        namespace: "collection",
        value: current.externalRef,
      });
    }
    await new MetadataRepository(trx).markStale(current.identityId);
  });
}

/**
 * Materializes a provider collection without making the provider response the library truth.
 * Existing identities are linked by provider alias; unknown movies are created conservatively,
 * and a provider failure leaves the prior membership untouched.
 */
export async function refreshMediaCollection(input: {
  db: Db;
  metadata: MetadataOrchestrator;
  collectionId: string;
  signal?: AbortSignal;
}): Promise<{
  report: RefreshReport;
  members: number;
  created: number;
  linked: number;
  newMovieIds: string[];
  newMovies: { identityId: string; title: string; year: number | null }[];
}> {
  const collections = new MediaCollectionRepository(input.db);
  const collection = await collections.get(input.collectionId);
  if (!collection) throw new Error("collection not found");
  if (collection.provider !== "tmdb" || collection.domain !== "movie" || !collection.externalRef) {
    throw new Error("only TMDB movie collections with an external reference can be refreshed");
  }

  const report = await input.metadata.refresh(
    collection.identityId,
    "collection",
    { title: collection.title },
    { providerPriority: ["tmdb"] },
    "background"
  );
  if (report.providersFailed.length > 0) {
    throw new Error(`collection metadata refresh failed: ${report.providersFailed[0]!.error}`);
  }
  if (report.providersSkipped.some((item) => item.provider === "tmdb")) {
    throw new Error(`collection metadata refresh skipped: ${report.providersSkipped[0]!.reason}`);
  }

  const metadata = new MetadataRepository(input.db);
  const details = await metadata.getField<unknown>(collection.identityId, "partDetails");
  const partCount = await metadata.getField<number>(collection.identityId, "partCount");
  const parts = details ? parseParts(details.value) : Number(partCount?.value ?? 0) === 0 ? [] : parseParts(null);

  // The provider/cache call is necessarily outside the transaction. Everything that turns those
  // details into canonical library state is one short transaction: cancellation, an alias conflict
  // or a member write failure must leave neither orphan movies nor a half-refreshed collection.
  let applied: {
    members: number;
    created: number;
    linked: number;
    newMovieIds: string[];
    newMovies: { identityId: string; title: string; year: number | null }[];
  };
  try {
    applied = await input.db.transaction().execute(async (trx) => {
      const transactionCollections = new MediaCollectionRepository(trx);
      const current = await transactionCollections.get(input.collectionId);
      if (!current) throw new Error("collection not found");
      if (
        current.revision !== collection.revision ||
        current.provider !== "tmdb" ||
        current.domain !== "movie" ||
        !current.externalRef
      ) {
        throw new MediaCollectionConflictError(
          "collection changed while its provider membership was being refreshed; retry"
        );
      }

      const identities = new IdentityRepository(trx);
      const aliases = await identities.listAliases(current.identityId);
      if (
        !aliases.some(
          (alias) =>
            alias.provider === "tmdb" &&
            alias.namespace === "collection" &&
            alias.value === current.externalRef
        )
      ) {
        await identities.setExternalAlias(current.identityId, {
          provider: "tmdb",
          namespace: "collection",
          value: current.externalRef,
        });
      }

      const movieAliases = await Promise.all(
        parts.map(async (part) => ({
          part,
          holders: await identities.findByExternalAlias("tmdb", "movie", part.providerId),
        }))
      );
      for (const { part, holders } of movieAliases) {
        if (holders.length > 1) {
          throw new Error(`collection member ${part.providerId} has an open identity conflict`);
        }
        if (holders.length === 1) {
          const exists = await trx
            .selectFrom("movies")
            .select("identity_id")
            .where("identity_id", "=", holders[0]!)
            .executeTakeFirst();
          if (!exists) throw new Error(`collection member ${part.providerId} is not a movie identity`);
        }
      }

      const movies = new MovieRepository(trx);
      const memberInputs: {
        resourceRef: string;
        memberIdentityId: string;
        title: string;
        year: number | null;
      }[] = [];
      const newMovieIds: string[] = [];
      const newMovies: { identityId: string; title: string; year: number | null }[] = [];
      let linked = 0;
      for (const { part, holders } of movieAliases) {
        input.signal?.throwIfAborted();
        const identityId =
          holders[0] ??
          (await movies.create({
            title: part.title,
            ...(part.year != null ? { year: part.year } : {}),
            monitored: current.monitored && current.monitorMode === "all",
          }));
        if (holders.length === 0) {
          newMovieIds.push(identityId);
          newMovies.push({ identityId, title: part.title, year: part.year });
          await identities.setExternalAlias(identityId, {
            provider: "tmdb",
            namespace: "movie",
            value: part.providerId,
          });
        } else {
          linked++;
        }
        memberInputs.push({
          resourceRef: `movie:${identityId}`,
          memberIdentityId: identityId,
          title: part.title,
          year: part.year,
        });
      }

      input.signal?.throwIfAborted();
      const updated = await transactionCollections.replaceMembersInCurrentTransaction(
        input.collectionId,
        memberInputs,
        { operation: "refresh" }
      );
      if (!updated) throw new Error("collection not found");
      // The member write increments the aggregate fence. Recording the successful provider attempt
      // must compare against that exact successor so no second writer can slip in between either
      // canonical change while this transaction is open.
      await transactionCollections.recordRefresh(input.collectionId, null, updated.revision);
      return {
        members: memberInputs.length,
        created: newMovieIds.length,
        linked,
        newMovieIds,
        newMovies,
      };
    });
  } catch (error) {
    if (error instanceof MediaCollectionConflictError) {
      await repairAfterRefreshConflict(input.db, input.collectionId);
    }
    throw error;
  }
  return {
    report,
    ...applied,
  };
}
