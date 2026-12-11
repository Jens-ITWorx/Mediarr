# Metadata & Identity Foundation (M24)

The canonical identity/metadata foundation — established BEFORE broad provider adapters so
every future adapter (TMDB, TVDB, MusicBrainz, OpenLibrary, ComicVine, creator-native, ...)
plugs into resilient, non-destructive contracts rather than reimplementing them.

## Permanent identity (M02, reaffirmed)

`media_identities` holds a Mediarr identity id that, once created, **never changes**. Provider
ids are `external_aliases` — added, re-pointed (a provider changed its id), or conflicting, none
of which touches the primary identity. Alias collisions become `identity_conflicts` (never a
silent merge). This is the spine: metadata churns, identity does not.

## Field-level provenance / confidence / manual locks (M02/M09)

`metadata_fields`: per (identity, field) value with `source_provider`, `source_id`,
`confidence`, `fetched_at`, `locked`, `stale`. `metadata_field_candidates` keeps non-winning
provider values as visible conflicts. A **manual lock** (a user-set field) is never overwritten
by a provider refresh. API: `PUT/GET/DELETE /metadata/:id/fields/:field[/lock]`.

## Provider contract

```ts
interface MetadataProvider {
  key: string;
  domains: string[];
  fetch(lookup: { domain; aliasValue?; title?; year? }): Promise<ProviderFieldValues>;
}
ProviderFieldValues = { fields: Record<string,unknown>; aliases?; confidence? }
```
A provider returns what it knows (omits the rest) and asserts its aliases + confidence.
Throwing = outage/miss.

## Resilient execution (M24 — `makeResilient`)

Every provider is wrapped so it inherits, uniformly:
- **timeout** per attempt;
- **bounded retry** with jittered backoff;
- **per-provider circuit breaker** (opens after N consecutive failures, cools down, fast-fails
  while open);
- **durable response cache** (`metadata_cache`) — fresh hits skip the network;
- **health telemetry** (`metadata_provider_health`): ok/fail counts, consecutive failures,
  latency, last error, breaker state (surfaced at `GET /metadata/providers/health`).

**The invariant the owner requires:** a provider outage NEVER corrupts a Mediarr identity. On
failure the wrapper serves the last cached response (stale-while-error); if there is no cache it
reports the failure and the orchestrator leaves existing fields untouched (a failed refresh is
non-destructive — `providersFailed` is reported, fields are not wiped). Proven in
`packages/metadata/src/resilient.test.ts`.

The runtime exposes `registerMetadataProvider(provider)` which wraps with `makeResilient`
automatically — adapters cannot forget resilience.

## Merge semantics (M24)

`MetadataOrchestrator.refresh(config.fieldMerge)` per field:
- **priority** (default): top provider that returned the field wins; the rest become candidates.
- **union**: array fields merged across providers (dedup, priority order) — genres, tags,
  alternate titles, image sets.
- **highest-confidence**: the most-confident provider's value wins.

## What M24 deliberately does NOT do

No broad provider adapters yet (owner: foundation first, not a provider-count exercise). The
adapters land next, each a thin `MetadataProvider` registered through `registerMetadataProvider`
— all resilience, caching, health, provenance and merge come for free from this foundation.

## Test evidence

`packages/metadata/src/resilient.test.ts` (9): caching, stale-while-error outage resilience,
non-destructive failure at the orchestrator, retry-then-success + health, breaker open + fast
fail, timeout, and all three merge strategies. `apps/server/src/compat-representation.test.ts`
covers the manual-lock/unlock/health API. 370 SQLite / 393 PG green.
