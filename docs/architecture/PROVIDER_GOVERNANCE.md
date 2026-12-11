# Provider Runtime Governance (M24.gov)

A layer **above** the per-call resilient wrapper ([`METADATA_IDENTITY_FOUNDATION.md`](METADATA_IDENTITY_FOUNDATION.md))
that governs the **rate** and **priority** of every metadata-provider request across the whole
app. Established before broad adapter implementation so each provider — AniList, MusicBrainz,
ComicVine, Open Library, TheTVDB, and every adapter that follows — honors its own real-world
usage rules by declaring a policy, not by hand-rolling throttling in the adapter.

Two clean responsibilities:

- **`resilient.ts` (`makeResilient`)** decides *whether a call succeeds* — timeout, retry,
  circuit breaker, durable cache, health telemetry.
- **`governance.ts` (`ProviderGovernor`)** decides *when a call may run* — foreground/background
  budgets, min-interval spacing, provider-native rate-limit backoff.

Adapters do the fetching and mapping; the governor decides scheduling; the wrapper decides
resilience. An adapter that throws `RateLimitError` is the only coupling — it lets a provider's
native 429 feed the governor's backoff.

## Interactive priority (the core owner requirement)

> Interactive user operations must take priority over background enrichment.

`ProviderGovernor.schedule(key, priority, run)` runs one **serial queue per provider** (the
correct model for a rate-limited upstream — parallel fan-out would just trip the limit). Two
lanes share that queue:

- **foreground** — an interactive lookup (a user opening a detail page, a manual "refresh
  metadata"). Inserted **ahead of every waiting background request** (preemption). While any
  foreground waiter exists it is the only candidate the scheduler will pick, throttled solely by
  its own large reserved budget.
- **background** — scheduled enrichment / backfill. Runs only when no foreground request is
  waiting **and** the background budget has room.

So a user lookup never waits behind a scheduled backfill, and backfill can never starve the
reserved foreground capacity. Priority flows end-to-end: `orchestrator.refresh(..., priority)` →
`provider.fetch(lookup, { priority })` → `makeResilient` schedules the live call through
`governor.schedule(key, priority, exec)`. Interactive callers pass `"foreground"`; the monitor
loop and enrichment jobs pass `"background"` (the default).

## Rate policy

```ts
interface RatePolicy {
  minIntervalMs: number;        // min spacing between requests (MusicBrainz = 1000 → 1 req/s)
  foregroundPerMinute: number;  // rolling-60s reserved budget for interactive lookups
  backgroundPerMinute: number;  // rolling-60s budget for background enrichment
  adaptive?: boolean;           // shrink the background budget on rate-limit responses
}
```

The governor enforces, per provider:

- **min-interval spacing** — the next request waits until `lastRequestAt + minIntervalMs`.
- **rolling-60s budgets** — separate foreground and background timestamp windows; a lane that
  has spent its budget waits out its oldest timestamp rather than hammering the upstream.
- **Retry-After backoff** — a `RateLimitError(provider, retryAfterMs)` sets `backoffUntil`; all
  requests to that provider pause until it elapses.
- **adaptive shrink/recover** (opt-in) — on a `RateLimitError` the background budget halves
  (min 1); each clean call nudges it back up by one toward the policy maximum. Conservative for
  aggressively-limited providers (ComicVine) without a manual tuning knob.

`stats(key)` exposes `{ foregroundLastMinute, backgroundLastMinute, backgroundBudget, backoffMs }`
for health/telemetry, surfaced on `GET /metadata/providers`.

## Provider descriptors

`ProviderDescriptor` binds a provider's identity, credentials, attribution, machine-readable
**usage policy** and rate policy in one place (`PROVIDER_DESCRIPTORS`). The runtime wires it up in
`registerMetadataProvider`: it applies `descriptor.ratePolicy` via `governor.setPolicy` and wraps
the adapter with `makeResilient(provider, db, { governor, cacheTtlMs })` (cache lifetime derived
from the usage policy). `GET /metadata/providers` returns each descriptor plus `credentialStatus`,
`enabled`, live governance stats and health — the Integration Center contract.

| Provider | Domains | Key | Default | Policy (min-interval / fg / bg) | Governance rationale |
|----------|---------|-----|---------|----------------------------------|----------------------|
| **TMDB** | movie, series, anime, season, episode, person, collection | `TMDB_API_KEY` | **off** | 25 ms / 240 / 120 | Primary movies/TV. Owner's own key (no bundled key); separate commercial terms. |
| **AniList** | anime, manga | none (public GraphQL) | **on** | 700 ms / 85 / 40 | ~90 req/min public API; no bundled key needed. |
| **MusicBrainz** | music | none, but identified UA | **on** | 1000 ms / 55 / 20 | Enforced **1 request/second** from an **identified** client. Mediarr sends a compliant `User-Agent` (app + contact) and spaces ≥ 1 s. |
| **ComicVine** | comic | `COMICVINE_API_KEY` | off | 1000 ms / 20 / 10, **adaptive** | Rate-limits aggressively per key; **non-commercial** API. Conservative adaptive budgeting; background shrinks on 429; aggressive caching. |
| **Open Library** | book, audiobook | none | on | 1500 ms / 20 / 5 | **Low-volume** API. Heavy caching + long TTL + small background budget. **Not** a bulk backend. |
| **TheTVDB** | series, anime | `TVDB_API_KEY` (+ `TVDB_PIN`) | **off** | 250 ms / 90 / 40 | Optional secondary/evidence. Each user supplies **their own** key; attribution/licensing project-tier dependent. **No bundled key** — disabled until configured. |

These policies encode the owner's explicit constraints: TMDB primary with the owner's own key;
Open Library low-volume/cached rather than bulk; MusicBrainz identified-client + 1 req/s;
ComicVine conservative adaptive + non-commercial; TheTVDB optional with its own licensing and no
bundled key.

## Machine-readable licensing (usage policy)

`ProviderDescriptor.usage` (`ProviderUsagePolicy`) makes each provider's **API/data terms of use**
machine-readable and distinct from the source-code license and from commercial-use rights (three
separate dimensions, never conflated): `access` (keyless-public | requires-own-credential),
`attributionRequired`, `commercialUse` (permitted | non-commercial-only | separate-license-required
| project-tier-dependent | unknown), `cachingRecommended`, `velocitySensitivity`, `termsUrl`, and a
factual `usageNotice` (states terms, draws no legal conclusions). The Integration Center renders
these so an owner understands what enabling a provider means (e.g. ComicVine: credential required,
attribution required, non-commercial API).

## Runtime credential model

Keyed providers (TMDB / ComicVine / TheTVDB) are normal Mediarr integrations, **configurable at
runtime** without rebuilding the container. `ProviderCredentialStore` (migration 0017,
`metadata_provider_credentials`) resolves each credential at **request time** — the store first,
then an env-var fallback (dev / CI / bootstrap / live tests). Each adapter takes a
`getApiKey()`/`getPin()` resolver rather than a build-time value. Handling matches the rest of
Mediarr: **redacted on read** (`•••`/`REDACTED_SECRET`), **merged on write** (a redacted value
posted back keeps the stored secret), never re-exposed in plaintext, never logged, never in the
support bundle (the bundle never queries the table). A missing credential yields
`CredentialMissingError`: the resilient wrapper records **no** health failure and does **not** open
the breaker, and the orchestrator reports the provider as **skipped** (`report.providersSkipped`),
not failed — an unconfigured provider is a clean no-op, so Movies/TV and Comics stay functional
without it. API: `PUT`/`DELETE /metadata/providers/:key/credentials` (admin-only, redacted echo).

## Field-level fallback

Per-domain, per-field provider strategy (identity from the authoritative provider; external-IDs /
alternate-titles / genres / artwork from the others) lives in the fallback matrix — see
[`METADATA_FALLBACK_MATRIX.md`](METADATA_FALLBACK_MATRIX.md). Last-response-wins is forbidden;
manual locks always win; every domain stays provider-resilient. Outage + conflict acceptance is
proven for every concrete provider in `outage-acceptance.test.ts`.

## TMDB, ComicVine, TheTVDB adapters

- **TMDB** (`providers/tmdb.ts`) — primary movies/TV. One request per lookup via
  `append_to_response`; movie/series/season/episode/person/collection; alternate titles, external
  IDs (`imdb` + `tvdb` cross-map evidence), artwork, release/availability. v3 `api_key` (redacted
  in logs) or v4 Bearer token. TMDB ids are aliases, never primary identity.
- **ComicVine** (`providers/comicvine.ts`) — comics volumes/issues/publishers/creators. Issue
  numbers kept as **raw strings** (decimals, `½`, `Annual 1`, missing tolerated); its object
  hierarchy is evidence, not Mediarr's canonical model; HTTP 420 / body `status_code 107`
  over-limit → `RateLimitError`; aggressive caching per its non-commercial policy.
- **TheTVDB** (`providers/tvdb.ts`) — optional secondary TV provider. Login handshake
  (`apikey` [+ `pin`] → cached bearer, refreshed on expiry/401); series identity + `remoteIds`
  (`imdb`/`tmdb`) cross-mapping evidence. Movies/TV correctness never depends on TVDB being
  configured.

## Open Library adapter (low-volume, cache-first)

`OpenLibraryProvider` (`providers/openlibrary.ts`) proves the "low-volume API, not a bulk
backend" constraint. It makes **exactly one request per lookup** — a title search
(`/search.json?title=…&limit=1`, a rich single response) or an authoritative work lookup by OLID
(`/works/{OLID}.json`) — with **no N+1** author/edition fan-out (a test asserts the single
request). Maps `title / author / year / overview / genres / cover` and asserts `book` (OLID) and
`isbn` aliases. The low-volume discipline is structural: the descriptor sets a wide min-interval
and a small background budget, and the resilient wrapper keeps a long cache TTL + SWR, so
enrichment draws from cache rather than hammering the upstream. On 429 → `RateLimitError`.

## MusicBrainz adapter (identified client + 1 req/s)

`MusicBrainzProvider` (`providers/musicbrainz.ts`) is the concrete proof of the strictest
governance policy. It resolves **release-groups** (albums — the acquisition-relevant music
identity) by MBID (from an alias) or title search, mapping to `title / artist / year / albumType
/ genres` (curated genres preferred, count-ranked folksonomy tags as fallback) and asserting the
release-group MBID (`music`) plus the artist MBID (`musicbrainz-artist`) aliases. Confidence
0.97 by MBID, otherwise MusicBrainz's own 0..100 search score scaled and capped at 0.95.

Two hard MusicBrainz obligations:

- **Identified User-Agent** — every request carries `Mediarr/<version> ( <contact> )`. The
  contact is the **deployer's** URL/email via `MUSICBRAINZ_CONTACT` (a test asserts the exact
  header and the `app ( contact )` shape). A Mediarr *user's* email is never used — that would
  leak PII to an unrelated service.
- **1 request/second** — enforced by the governor (`minIntervalMs: 1000`), not by the adapter.
  On HTTP 429 the adapter throws `RateLimitError("musicbrainz", …)` so the governor also backs
  off.

## AniList adapter (first concrete provider)

`AniListProvider` (`providers/anilist.ts`) proves the governed + resilient contract end-to-end.
Public AniList GraphQL (`https://graphql.anilist.co`, no key for reads); one `Media` query by
anilist id (from an alias) or title search. Maps to `title / overview / genres / year /
episodeCount / chapterCount / volumeCount / status / score / poster / alternateTitles`; asserts
aliases `{ <domain>: id }` and `{ mal-<domain>: idMal }`; confidence 0.95 by id, 0.8 by title
search. On HTTP 429 it throws `RateLimitError("anilist", …)` (honoring `Retry-After`) so the
governor backs off. The GraphQL endpoint is constructor-injectable for tests.

## Degraded-provider guarantee

The owner requirement — *existing Mediarr identities and cached metadata stay fully usable when
an upstream provider is unavailable* — is proven by acceptance tests
(`governance.test.ts`), not just asserted:

1. **Cached metadata is served (stale-if-error).** A warm cache entry resolves the same lookup
   from the durable cache after the upstream drops — the caller is never blocked and no error
   surfaces.
2. **Identity is never corrupted.** With no usable cache, a down provider surfaces a failure in
   the refresh report but leaves existing `metadata_fields` **untouched** — a manual/seeded
   value survives an outage intact. (Note: once the orchestrator learns a provider alias, a
   later refresh keys the lookup by that alias, a deliberately different cache key than a
   first-time title lookup — so a cold alias-keyed cache correctly reports the outage while the
   identity stays whole.)

Governance never authorizes destruction: a rate-limit or outage only *delays or skips* a
request. Nothing in this layer can delete or overwrite curated data.

## Files

- `packages/metadata/src/governance.ts` — `ProviderGovernor`, `RatePolicy`,
  `ProviderDescriptor`, `RateLimitError`, `PROVIDER_DESCRIPTORS`.
- `packages/metadata/src/providers/anilist.ts` — `AniListProvider`.
- `packages/metadata/src/providers/musicbrainz.ts` — `MusicBrainzProvider` (identified UA + 1
  req/s); `providers/musicbrainz.test.ts`.
- `packages/metadata/src/providers/openlibrary.ts` — `OpenLibraryProvider` (low-volume,
  single-request, cache-first); `providers/openlibrary.test.ts`.
- `packages/metadata/src/resilient.ts` — governor + stale-while-revalidate wiring in
  `makeResilient`.
- `packages/metadata/src/orchestrator.ts` — `RequestPriority`, `MetadataLookup`, priority
  threaded through `refresh`/`fetch`.
- `apps/server/src/services/runtime.ts` — `metadataGovernor`, `registerMetadataProvider`,
  default AniList registration.
- `apps/server/src/routes/metadata.ts` — `GET /metadata/providers` (descriptors + governance +
  health).
- `packages/metadata/src/governance.test.ts` — governor priority/rate/backoff, AniList mapping +
  429, degraded-provider acceptance tests.

No new migration: governance is in-memory scheduling over the existing `metadata_cache` /
`metadata_provider_health` tables (migration 0015).
