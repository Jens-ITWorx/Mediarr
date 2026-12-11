# Resource Governance — Architecture (M31)

A first-class admission layer over the durable Job Engine so heavy archival/background work cannot
starve interactive, time-sensitive automation. Engine: `@mediarr/jobs/governor.ts` (`ResourceGovernor`).
Migration: `0026_resource_governance`.

## Where it plugs in

`JobEngine` consults an optional `ResourceAdmission` (the governor) inside `#claimOne`, AFTER the fast
per-type concurrency check and BEFORE the atomic claim. A refused candidate records `waiting_reason` +
`workload` and is skipped (its slot is never consumed). An admitted candidate is claimed atomically and
the governor acquires a durable resource lease. On finish/cancel the lease is released; the heartbeat
extends it; `recoverStale` reclaims leases whose worker died. Behaviour is unchanged when no governor
is configured.

## Workloads (configurable priority order)

```
interactive > new-release > import > hunt > upgrade > archival > enrichment > integrity
```

Job types map to workloads by a default table (a per-enqueue `workload` overrides). Nothing is
hardcoded that cannot be reconfigured via the policy document.

## Controls

- **global**: `maxConcurrent`, `reservedInteractive` (non-interactive work may not consume the reserved
  slots).
- **per-workload** concurrency (e.g. archival 2, integrity 1).
- **per-key limits**: `keyLimits["client:qbit"]`, `["indexer:x"]`, `["provider:tmdb"]`,
  `["extractor:youtube"]`, `["domain:movie"]`, `["integration:y"]` — keys derived from the job payload.
- **pools**: `pools.cpu/disk/net` — bound simultaneous resource-class-heavy jobs.
- **windows**: `windows.heavy` (start/end + workloads) — heavy work only in the configured window
  (wall-clock; handles windows crossing midnight). No privileged host access.
- Integrates with — does not duplicate — the existing metadata provider-governance request budgets
  (the governor limits concurrency; provider governance owns per-second rate budgets).

## Fairness (anti-starvation)

**Aging**: a job that has waited past `aging.promoteAfterSeconds` is promoted into a **free
non-reserved** slot even when its per-workload concurrency is hit — so low-priority work always
eventually progresses, and higher-priority interactive capacity is never touched. Documented, bounded,
tested.

## Durable resource leases (migration 0026)

`resource_leases`: `job_id`, `workload`, `resource_class`, `keys[]`, `acquired_at`, `heartbeat_at`,
`expires_at`, `released_at`. Admission counts live (unexpired, unreleased) leases — real state, not an
in-memory guess. A worker crash leaves an expired lease that `recoverStale` reclaims (mirroring the job
lease recovery), so slots never leak. `jobs.waiting_reason` + `jobs.workload` carry explainability.

## Explainability

`/resources/waiting` lists queued jobs and their `waiting_reason`
("archival limited to 2 concurrent", "client:qbit limit reached (3/3)", "capacity reserved for
interactive work", "heavy jobs (archival) allowed only 23:00–06:00"). `/resources/leases` shows live
consumption. `/resources/policy` reads/updates the configurable policy (admin, persisted in
app_settings, hot-reloaded into the governor). `/resources/impact` estimates a large operation's scope
with every figure tagged **known / estimated / unknown** — never a fake completion time.

## Tests & gates

14 governor tests (SQLite + PostgreSQL: reserved interactive, global/per-workload/per-key/pool limits,
aging promotion, heavy windows, lease acquire/release/stale-reclaim) + an engine-integration test
(admission gates the engine, waiting reason accurate, no job loss, cancellation releases, graceful
drain) + a resources API test. Migration 0026 on SQLite + PostgreSQL 17.

## Residuals

- Operations UI for waiting/leases folds into M35 (API is ready).
- Deeper Unraid array/cache awareness is configuration-driven.
