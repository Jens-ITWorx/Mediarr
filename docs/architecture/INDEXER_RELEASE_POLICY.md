# Indexers, Federated Search, Release Intelligence and Policy

## Indexer runtime

Mediarr needs two levels:
1. native protocol adapters: Torznab, Newznab, RSS and defined JSON APIs;
2. declarative definition runtime for indexer-specific login/search/parsing behavior.

Definition schema should support:
- identity/name/privacy/language/protocol;
- links/legacy links;
- capabilities/categories;
- configurable fields and secrets;
- login flow/cookies;
- search paths/methods/inputs;
- JSON/XML/HTML extraction;
- selectors/filters/transforms;
- paging;
- download links/infohash/magnet;
- request delay;
- rate/query/grab constraints;
- minimum seeders;
- minimum seed ratio/time and pack seed time metadata;
- prefer magnet where relevant;
- optional dedicated download-client preference;
- required proxy/FlareSolverr capability.

Investigate current Cardigann V11 schema behavior clean-room. If compatible user-supplied definitions can run without redistributing GPL assets, design for that. Keep licensing review explicit.

## Federated Search Query Planner

See `SEARCH_HUNT_IDENTITY.md`. Search is intent-driven, capability-aware and ID/alias aware. Indexers receive the strongest query they support. Text fallback is generated only when needed. Results stream incrementally, are grouped/deduplicated without losing source provenance, and are cached under a versioned query-plan key.

## Indexer Observatory

Per indexer:
- availability/health;
- last success/failure;
- median/p95 latency;
- search count;
- result count;
- grab count;
- successful import contribution;
- auth failures;
- rate-limit/request-delay windows;
- query/grab budget;
- proxy status;
- recent error samples.

Allow automatic temporary degradation/circuit breaking with clear recovery policy.

## Release pipeline

```text
Raw result
→ Normalize
→ Parse
→ Resolve target identity
→ Validate
→ Quality classification
→ Custom format evaluation
→ Policy evaluation
→ Safety/rejection checks
→ Score
→ Rank
→ Decision snapshot
```

## Decision snapshot

Persist facts and rule/config versions used at decision time. The UI must reproduce why an automatic grab happened even after profiles later changed.

## Hunt engine

Missing/cutoff/upgrade searches are durable campaigns with query budgets, cooldowns, fairness and backpressure—not one huge loop. Every attempt persists its plan/result/next eligibility.

## Policy & Config Lab

Inspired by strong Profilarr/Recyclarr/Configarr concepts but native to Mediarr:
- reusable regex/pattern libraries;
- custom-format test cases;
- per-condition pass/fail breakdown;
- quality-profile release simulation;
- historical simulation over recent results;
- upstream preset layer + local overrides;
- desired-state semantic diff;
- preview before TRaSH/preset/config sync;
- schema validation;
- rollback/history/drift;
- impact estimates where feasible.

## Automation rules

A higher-level rule system binds policies based on media/domain/tags/root/user/source. Rules can select quality profile, subtitle profile, download routing, root folder, retention, naming and search strategy. Every effective rule is traceable.
