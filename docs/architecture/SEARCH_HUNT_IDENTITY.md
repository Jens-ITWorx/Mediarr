# Federated Search, Hunt Engine and Identity Graph

These systems separate Mediarr from a simple *znab aggregator.

## 1. Identity graph

Every media entity owns a stable Mediarr ID. External IDs and textual names are aliases attached to that identity.

Model concepts:
- `MediaIdentity`
- `ExternalIdentityAlias(provider, namespace, value, confidence, verifiedAt)`
- `TitleAlias(title, language, region, type, validFrom/To)`
- `IdentityRelation` for edition/work/recording/series mappings
- `IdentityConflict` for ambiguous provider merges
- `ManualIdentityOverride`

Provider refresh must not change the primary Mediarr identity. Merge/split operations are explicit, audited and reversible at the metadata layer.

## 2. Field-level metadata provenance

Store meaningful metadata fields with source/provenance rather than treating a provider response as one opaque record.

A resolved field may include:
- value;
- source provider;
- fetchedAt;
- source ID;
- confidence;
- manual lock;
- stale state;
- conflict candidates.

Provider priority is configurable by domain/library and, where useful, by field. Manual values win unless explicitly unlocked.

## 3. Query planner

Input is a `SearchIntent`, not a prebuilt string.

The planner considers:
- media domain and target granularity;
- known external IDs;
- aliases/alternate titles;
- year/date/season/episode/absolute/edition/recording constraints;
- indexer capabilities/categories;
- indexer health and rate budget;
- privacy/protocol policy.

Candidate plan sequence can include:
1. exact external-ID query;
2. alternate provider-ID query after identity conversion;
3. canonical title + year/season/episode;
4. regional/scene/romanized aliases;
5. domain-specific fallback query.

Every generated query is inspectable.

## 4. Federated execution

Do not wait unboundedly for the slowest indexer.

Requirements:
- bounded per-indexer deadline;
- cancellation;
- global and per-indexer concurrency;
- rate/query budget admission before dispatch;
- circuit-breaker/degraded indexer awareness;
- short-lived result cache keyed by normalized intent and definition/config version;
- partial-result streaming through SSE for interactive search;
- deterministic pagination/continuation semantics.

The UI shows which indexers are still running, rate-limited, skipped or failed.

## 5. Canonical result deduplication

Equivalent results from multiple sources become one `ReleaseCandidateGroup` while preserving source-specific grab options.

Use the strongest available combination of:
- infohash;
- normalized NZB GUID/content identity;
- release title parser canonicalization;
- size tolerance;
- group/source identity;
- domain-specific edition/episode/track evidence.

Never erase provenance. A group can show that the same release exists on multiple indexers with different freeleech/age/availability.

## 6. Search attempt ledger

Persist each search intent/campaign attempt:
- target;
- trigger;
- query plan version;
- dispatched/skipped indexers;
- result/rejection counts;
- winner/no-winner reason;
- duration/rate cost;
- next eligible retry.

This supports `Why is this still missing?` without log archaeology.

## 7. Hunt / Search Campaign Engine

Campaign types:
- Missing
- Cutoff Unmet
- Upgrade Opportunity
- Repair/Corrupt
- Metadata-rematched target
- User-defined scoped campaign

Campaign scheduling must apply:
- small batches;
- fairness between libraries/domains;
- age/priority policy;
- randomized jitter;
- queue capacity backpressure;
- indexer rate budgets;
- cooldown after zero results or all-rejected results;
- future-release suppression;
- pause/resume/cancel;
- max work per window.

A large back catalog must not cause an API storm after startup.

## 8. Search strategy simulation

Policy Lab can run a search plan in dry-run/simulation mode using cached/historical candidates to show:
- estimated queries;
- indexers used/skipped;
- candidates that would win;
- likely download/storage impact;
- changes versus current policy.
