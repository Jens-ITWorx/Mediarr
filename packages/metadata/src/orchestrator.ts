import type { Db } from "@mediarr/database";
import { IdentityRepository, MetadataRepository } from "@mediarr/domain";
import { CredentialMissingError, CredentialRejectedError, MetadataNoMatchError } from "./governance.js";
import { applyProviderOrder, parseProviderOrders, PROVIDER_ORDER_KEY } from "./provider-order.js";

/**
 * Metadata orchestration with FIELD-LEVEL provider fallback (SECOND_PASS_AUDIT P0 §3 / the
 * Readarr failure mode). A provider outage degrades individual fields to the next provider in
 * priority order instead of failing the whole refresh; manual locks are honored by the M02
 * provenance layer; provider IDs land as aliases, never as the primary identity.
 */

export interface ProviderArtworkCandidate {
  id: string;
  kind: "poster" | "backdrop";
  url: string;
  width?: number;
  height?: number;
  language?: string | null;
}

export interface ProviderFieldValues {
  /** Successful negative lookup; cached without marking the provider unhealthy. */
  noMatch?: boolean;
  /** field name → value; a provider simply omits fields it does not know */
  fields: Record<string, unknown>;
  /** Bounded discovery evidence only; never applied by an ordinary metadata refresh. */
  artwork?: ProviderArtworkCandidate[];
  /** external ids this provider asserts, e.g. {namespace: "movie", value: "603"} */
  aliases?: { namespace: string; value: string }[];
  /** 0..1 — provider's own confidence in this match */
  confidence?: number;
}

export type RequestPriority = "foreground" | "background";

export interface MetadataLookup {
  domain: string;
  aliasValue?: string;
  /** A verified TheTVDB series id, for a provider that can look a series up by it. */
  tvdbId?: string;
  title?: string;
  year?: number;
}

/**
 * The provider's own id for this kind of item. One identity also carries the provider's numbers for
 * other things (a film's TMDB collection, its IMDb number), and those must never be looked up as
 * if they were the item itself.
 */
function ownAlias<T extends { provider: string; namespace: string; value: string }>(
  aliases: T[],
  provider: string,
  domain: string,
  namespace?: string
): T | undefined {
  const mine = aliases.filter((a) => a.provider === provider);
  const exact = mine.find((a) => a.namespace === (namespace ?? domain));
  // TMDB and TheTVDB always name their own ids after the domain. Other providers use their own
  // namespace names (google-books, metron-series), so there the first alias still counts.
  if (exact || namespace || provider === "tmdb" || provider === "tvdb") return exact;
  return mine[0];
}

export interface MetadataProvider {
  readonly key: string;
  /** domains this provider serves (capability registry keys) */
  readonly domains: string[];
  /**
   * Fetches metadata for an entity. `lookup` carries whatever the caller knows: an existing
   * alias for this provider, or title/year search terms. `opts.priority` lets governed wrappers
   * put interactive lookups ahead of background enrichment. Throwing = provider outage/miss.
   * `opts.fresh` requires a live response: governed wrappers refuse all cache fallbacks.
   */
  fetch(
    lookup: MetadataLookup,
    opts?: { priority?: RequestPriority; signal?: AbortSignal; fresh?: boolean }
  ): Promise<ProviderFieldValues>;
}

/**
 * Per-field merge strategy (M24):
 * - "priority" (default): highest-priority provider that returned the field wins; lower values
 *   are recorded as visible conflict candidates.
 * - "union": array fields are merged across providers (dedup, priority order preserved) — for
 *   genres, tags, alternate titles, image sets.
 * - "highest-confidence": the value from the provider with the greatest confidence wins.
 */
export type FieldMergeStrategy = "priority" | "union" | "highest-confidence";

export interface RefreshConfig {
  /** provider keys in priority order for this domain */
  providerPriority: string[];
  /** per-field overrides: field name → provider keys in priority order */
  fieldPriority?: Record<string, string[]>;
  /** per-field merge strategy (default "priority") */
  fieldMerge?: Record<string, FieldMergeStrategy>;
}

export interface RefreshReport {
  identityId: string;
  fieldsApplied: Record<string, string>; // field → winning provider
  fieldsSkippedLocked: string[];
  providersFailed: { provider: string; error: string }[];
  /** providers skipped because they are not configured (no credential) — NOT failures */
  providersSkipped: { provider: string; reason: string }[];
  aliasesUpdated: number;
  conflicts: string[];
}

export class MetadataOrchestrator {
  readonly #identities: IdentityRepository;
  readonly #metadata: MetadataRepository;
  readonly #providers = new Map<string, MetadataProvider>();

  constructor(private readonly db: Db) {
    this.#identities = new IdentityRepository(db);
    this.#metadata = new MetadataRepository(db);
  }

  async #providerOrders(): Promise<Record<string, string[]>> {
    const row = await this.db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", PROVIDER_ORDER_KEY)
      .executeTakeFirst();
    if (!row) return {};
    try {
      return parseProviderOrders(JSON.parse(row.value));
    } catch {
      return {};
    }
  }

  register(provider: MetadataProvider): void {
    if (this.#providers.has(provider.key))
      throw new Error(`Provider "${provider.key}" already registered`);
    this.#providers.set(provider.key, provider);
  }

  /** Fetch through the registered provider without changing identity or field evidence. */
  async fetchProvider(
    providerKey: string,
    lookup: MetadataLookup,
    options?: { priority?: RequestPriority; signal?: AbortSignal; fresh?: boolean }
  ): Promise<ProviderFieldValues> {
    const provider = this.#providers.get(providerKey);
    if (!provider || !provider.domains.includes(lookup.domain))
      throw new Error("Metadata provider is unavailable for this domain");
    return provider.fetch(lookup, options);
  }

  /**
   * Refreshes an identity's metadata: queries providers in priority order, applies each FIELD
   * from the highest-priority provider that returned it, records lower-priority values as
   * conflict candidates via the provenance layer, updates aliases, and reports everything.
   */
  async refresh(
    identityId: string,
    domain: string,
    /** `aliasNamespace` narrows the id when one domain covers two kinds (comic volume or issue). */
    lookup: { title?: string; year?: number; aliasNamespace?: string },
    config: RefreshConfig,
    /** interactive refreshes pass "foreground" so they preempt background enrichment (M24.gov) */
    priority: RequestPriority = "background"
  ): Promise<RefreshReport> {
    // ST067: the operator's fallback order permutes this domain's chains (never adds providers).
    config = applyProviderOrder(config, (await this.#providerOrders())[domain]);
    await this.#metadata.markStale(identityId);
    const report: RefreshReport = {
      identityId,
      fieldsApplied: {},
      fieldsSkippedLocked: [],
      providersFailed: [],
      providersSkipped: [],
      aliasesUpdated: 0,
      conflicts: [],
    };

    const existingAliases = await this.#identities.listAliases(identityId);
    const results = new Map<string, ProviderFieldValues>();

    for (const providerKey of config.providerPriority) {
      const provider = this.#providers.get(providerKey);
      if (!provider || !provider.domains.includes(domain)) continue;
      const alias = ownAlias(existingAliases, providerKey, domain, lookup.aliasNamespace);
      const tvdb =
        !alias && providerKey === "tmdb" && domain === "series"
          ? ownAlias(existingAliases, "tvdb", "series")
          : undefined;
      try {
        const result = await provider.fetch(
          {
            domain,
            ...(alias ? { aliasValue: alias.value } : {}),
            ...(tvdb && tvdb.confidence >= 0.9 ? { tvdbId: tvdb.value } : {}),
            ...(lookup.title !== undefined ? { title: lookup.title } : {}),
            ...(lookup.year !== undefined ? { year: lookup.year } : {}),
          },
          { priority }
        );
        if (result.noMatch) {
          report.providersSkipped.push({
            provider: providerKey,
            reason: "no matching catalog entry",
          });
          continue;
        }
        results.set(providerKey, result);

        for (const a of result.aliases ?? []) {
          const { conflictId } = await this.#identities.setExternalAlias(identityId, {
            provider: providerKey,
            namespace: a.namespace,
            value: a.value,
            ...(result.confidence !== undefined ? { confidence: result.confidence } : {}),
          });
          report.aliasesUpdated++;
          if (conflictId) report.conflicts.push(conflictId);
        }
      } catch (err) {
        // An unconfigured provider is a clean no-op, not a failure — the domain stays fully
        // functional through the other providers (provider resilience).
        if (err instanceof CredentialMissingError) {
          report.providersSkipped.push({ provider: providerKey, reason: "not configured" });
        } else if (err instanceof CredentialRejectedError) {
          report.providersSkipped.push({ provider: providerKey, reason: "credential rejected" });
        } else if (err instanceof MetadataNoMatchError) {
          report.providersSkipped.push({
            provider: providerKey,
            reason: "no matching catalog entry",
          });
        } else {
          report.providersFailed.push({ provider: providerKey, error: (err as Error).message });
        }
      }
    }

    // union of all offered fields, each resolved by its own priority chain
    const allFields = new Set<string>();
    for (const r of results.values()) for (const f of Object.keys(r.fields)) allFields.add(f);

    for (const field of allFields) {
      const chain = config.fieldPriority?.[field] ?? config.providerPriority;
      const strategy = config.fieldMerge?.[field] ?? "priority";
      // providers that returned this field, in the field's priority order
      const contributors = chain
        .map((k) => ({ key: k, result: results.get(k) }))
        .filter(
          (c): c is { key: string; result: ProviderFieldValues } =>
            Boolean(c.result) && field in (c.result?.fields ?? {})
        );
      if (contributors.length === 0) continue;

      let winnerKey: string;
      let mergedValue: unknown;
      if (strategy === "union") {
        // union of array values across all contributors, dedup, priority order preserved
        const seen = new Set<string>();
        const merged: unknown[] = [];
        for (const c of contributors) {
          const v = c.result.fields[field];
          for (const item of Array.isArray(v) ? v : [v]) {
            const k = JSON.stringify(item);
            if (!seen.has(k)) {
              seen.add(k);
              merged.push(item);
            }
          }
        }
        mergedValue = merged;
        winnerKey = contributors.map((c) => c.key).join("+");
      } else if (strategy === "highest-confidence") {
        const best = contributors.reduce((a, b) =>
          (b.result.confidence ?? 0) > (a.result.confidence ?? 0) ? b : a
        );
        mergedValue = best.result.fields[field];
        winnerKey = best.key;
      } else {
        mergedValue = contributors[0]!.result.fields[field];
        winnerKey = contributors[0]!.key;
      }

      const winnerProvider = winnerKey.split("+")[0]!;
      // Preserve the value already applied before a stronger source replaces it. That value can
      // come from file/OPF evidence, a provider which is currently unavailable, or a provider no
      // longer present in the active priority list. Without this read-before-write it disappears
      // from provenance even though it is valuable conflict evidence.
      const previous = await this.#metadata.getField(identityId, field);
      if (
        previous &&
        !previous.locked &&
        previous.sourceProvider !== winnerProvider &&
        JSON.stringify(previous.value) !== JSON.stringify(mergedValue)
      ) {
        await this.#metadata.recordCandidate(
          identityId,
          field,
          previous.value,
          previous.sourceProvider,
          previous.confidence
        );
      }

      const outcome = await this.#metadata.setField(identityId, field, mergedValue, {
        provider: winnerProvider,
        ...(strategy === "highest-confidence"
          ? { confidence: contributors.find((c) => c.key === winnerKey)?.result.confidence ?? 0.8 }
          : {}),
      });
      if (outcome.applied) report.fieldsApplied[field] = winnerKey;
      else report.fieldsSkippedLocked.push(field);

      // non-winning contributors preserved as visible conflict candidates (priority strategy)
      if (strategy === "priority") {
        for (const c of contributors.slice(1)) {
          await this.#metadata
            .recordCandidate(identityId, field, c.result.fields[field], c.key)
            .catch(() => undefined);
        }
      }
    }
    return report;
  }
}
