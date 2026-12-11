# MonitorableSource — the one recurring-monitoring machinery (M26)

Owner requirement: every recurring domain (series, artists, authors, comic series, podcasts,
YouTube channels, playlists, feeds, lists, collections) reuses ONE durable monitoring/cursor/
policy machinery — never a per-domain scheduler loop. Historical backfill and future monitoring
are SEPARATE concepts.

## Model

`monitorable_sources` (migration 0016): a durable subscription carrying `kind`, `provider`,
`locator`, `label`, optional `identity_ref`, monitoring `mode`, `filter`, `policy`, a durable
`cursor` (checkpoint), `backfill_state`, `paused`, `poll_interval_seconds`, and health columns
(`last_check_at`/`last_success_at`/`last_change_at`/`next_check_at`/`last_error`).

`discovered_items`: a dedupe ledger, one row per (source, stable external id), with the action
taken (`discovered`/`review`/`accepted`/`acquiring`/`acquired`/`skipped`/`ignored`) and a reason.
This makes re-discovery idempotent and enables downtime catch-up.

## Contract

A domain implements only a `MonitorProvider`:
```ts
interface MonitorProvider {
  key; kinds;
  discover({ locator, cursor, direction: "future"|"backfill", limit }): Promise<{ items; cursor; nextPollAfter? }>;
}
```
Everything else — scheduling, cursor, modes, filters, dedupe, health, acquisition dispatch — is
the shared `MonitorEngine`.

## Monitoring modes (future behavior)

`discover_only` (record only), `review` (queue for human decision), `future_only` / `auto_future`
/ `future_filtered` (acquire new items, with filters), `paused`. `actionForMode` maps each to a
generic `record`/`review`/`acquire`/`skip` — one implementation for all domains.

## Filters (uniform)

`MonitorFilter` (title include/exclude, min/max duration, type-exclude, since-date) is matched
generically against `DiscoveredItem.metadata`, so YouTube "ignore Shorts/livestreams", podcast
type filters, and duration gates all share one code path.

## Backfill is separate

`requestBackfill(source, { newest N | since date | all })` sets `backfill_state`, walked
independently of the future cursor (`direction: "backfill"`). Future monitoring never blocks on
history and vice-versa.

## One loop

A single `monitor.tick` job (5-min interval) drains up to N due sources per run — no
domain-specific schedulers. `runtime.registerMonitorProvider(p)` is the only wiring a recurring
domain needs; `onAcquire` is the domain's hook to turn an accepted item into an acquisition
(Podcasts M38, YouTube M28 provide theirs; the default emits `monitor.item.accepted` and leaves
the item pending domain wiring).

## Resilience

A provider error reschedules the source and records `last_error` non-destructively (never
stuck, never lost). Rate-limit hints (`nextPollAfter`) are honored when scheduling the next poll.

## Test evidence

`packages/monitoring/src/engine.test.ts` (7): auto_future acquire + cursor advance + idempotent
re-tick + new-item-only; discover_only; review; filters (title/duration/type/since); future_only
start-at-now; pause/resume; non-destructive provider error. `apps/server/src/monitoring-api.test.ts`
(3): source CRUD, review queue accept, pause, backfill request, one-loop registration.
380 SQLite / 403 PG green.

## Consumers (next)

Podcasts (M38), Creator/YouTube (M28), and recurring monitoring for series/artists/authors/comic
series all register a `MonitorProvider` here. None add a scheduler.
