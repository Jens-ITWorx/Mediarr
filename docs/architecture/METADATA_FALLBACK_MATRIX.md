# Metadata Fallback Matrix (M24.gov)

The canonical, **field/capability-specific** provider strategy per domain. It is deliberately
**not** a flat `providerPriority = [A, B, C]`: identity comes from one authoritative provider
while evidence fields (external IDs, alternate titles, genres, artwork) draw from the others, each
with its own priority chain and merge strategy. Source: `packages/metadata/src/fallback.ts`
(`FALLBACK_MATRIX`, `refreshConfigForDomain`, `providerCacheTtlMs`).

## Book catalogue during an outage

The book search route first tries Open Library. After a temporary network or service
failure, an authenticated user can repeat a successful search with the same query,
limit and provider. The response carries `x-mediarr-book-catalogue: cached`.
The server resolves local ownership and artwork again. A new search or a search
after a restart requires the provider. The in-memory cache holds up to 64 result
sets of 64 KiB each with the Open Library TTL. Empty responses clear the prior result.

## Cross-cutting invariants

| Invariant | Behavior |
|-----------|----------|
| **Manual lock wins** | A user-locked field is never overwritten by any provider — proven while the provider is live (`outage-acceptance.test.ts`). |
| **Last-response-wins is forbidden** | The winner is the highest-priority (or highest-confidence) provider that returned the field, independent of registration/arrival order. Losing values are kept as visible conflict candidates. |
| **Provider resilience** | Every domain stays functional if its preferred provider is down or unconfigured; each field degrades to the next provider that offers it. |
| **Cache lifetime per provider** | Derived from the provider's usage policy (`providerCacheTtlMs`): velocity-sensitive / low-volume providers are cached longer so a degraded upstream keeps serving. |
| **Unconfigured ≠ failed** | A keyed provider with no credential is skipped (`report.providersSkipped`), never counted as an outage. |

## Per-domain matrix

Cache TTL is the preferred provider's `providerCacheTtlMs` (7 days for high velocity-sensitivity
providers — MusicBrainz / Open Library / ComicVine; 24 h for moderate — TMDB / AniList / TheTVDB).

| Domain | Preferred | Fallback / evidence | Field-specific priority | Merge | Cache TTL | Degraded behavior |
|--------|-----------|---------------------|-------------------------|-------|-----------|-------------------|
| **movie** | TMDB | — | identity/artwork/external-ids → TMDB | genres, alternateTitles → **union** | 24 h | Cached movie metadata served; identity + locked fields intact. |
| **series** | TMDB | TheTVDB *(if configured)* | title/status → TMDB→TVDB; seasonCount/episodeCount → TMDB | genres, alternateTitles → **union** | 24 h | TMDB primary; series stays fully functional when TVDB is unconfigured. |
| **season** | TMDB | — | TMDB | priority | 24 h | Cached season metadata served on outage. |
| **episode** | TMDB | — | TMDB | priority | 24 h | Cached episode metadata served on outage. |
| **person** | TMDB | — | TMDB | priority | 24 h | Cached person metadata served on outage. |
| **collection** | TMDB | — | TMDB | priority | 24 h | Cached collection metadata served on outage. |
| **anime** | AniList | TMDB, TheTVDB *(evidence)* | title/episodeCount/year/status → AniList→TMDB→TVDB | genres, alternateTitles → **union** | 24 h | AniList is the anime identity; TMDB/TVDB only enrich TV-representation aliases where mapped. |
| **manga** | AniList | — | AniList | genres, alternateTitles → **union** | 24 h | Cached manga metadata served on outage. |
| **music** | MusicBrainz | — | MusicBrainz | genres → **union** | 7 days | MusicBrainz identity (CC0 identifiers); cached metadata served on outage. |
| **book** | Open Library | *(future providers)* | Open Library | genres → **union** | 7 days | Low-volume, long cache; served from cache on outage. |
| **audiobook** | Open Library | *(future providers)* | Open Library | genres → **union** | 7 days | Low-volume, long cache; served from cache on outage. |
| **comic** | ComicVine *(when configured)* | *(future alternatives)* | ComicVine | genres → **union** | 7 days | Non-commercial; Comics domain stays functional if ComicVine is absent. |

## External-ID cross-mapping

Provider IDs are recorded as `external_aliases` (evidence), never as the Mediarr primary
identity. Cross-provider mapping evidence flows automatically:

- **TMDB → series**: `external_ids` yields `imdb` and **`tvdb`** aliases (TV).
- **TheTVDB → series**: `remoteIds` yields `imdb` and **`tmdb`** aliases.
- **AniList → anime/manga**: the AniList id plus the **MAL** id (`mal-<domain>`).
- **TMDB → movie**: `imdb` alias plus a `collection` reference.

An anime's TV representation (a separate `series` identity) picks up TMDB/TVDB aliases through the
`series` domain refresh — the anime identity itself stays AniList-authored.

## How it is applied

`refreshConfigForDomain(domain)` compiles a matrix entry into the orchestrator's `RefreshConfig`
(`providerPriority` + `fieldPriority` + `fieldMerge`). The orchestrator resolves each field from
its own chain, unions evidence fields, records non-winning values as conflict candidates, and
honors manual locks. `providerCacheTtlMs` is applied at `makeResilient` registration so cache
lifetime is real, not documentation-only. Acceptance: `fallback.test.ts` (field-level resolution)
and `outage-acceptance.test.ts` (the 9-point outage invariant + conflict resolution) for every
concrete provider.
