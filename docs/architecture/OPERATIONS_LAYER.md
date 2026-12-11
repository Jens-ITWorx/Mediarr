# Unified Operations Layer — Architecture (M35)

One coherent operational model — "what requires attention, why, and what can I safely do about it?".
Services: `apps/server/src/services/operations.ts`. Migration: `0028_operations`. Routes:
`routes/operations.ts`. UI: `pages/OperationsPage.tsx` + a global runtime-mode banner in the AppShell.

## Global runtime modes (`RuntimeModeService`)

Durable mode in `app_settings["runtime.mode"]`. Each mode has documented semantics + a pre-confirm
impact list:

| Mode        | new acquisition | background | destructive | new work |
| ----------- | --------------- | ---------- | ----------- | -------- |
| Normal      | ✓               | ✓          | ✓           | ✓        |
| Paused      | ✗               | ✓          | ✓           | ✓        |
| Maintenance | ✗               | ✗          | ✓           | ✓        |
| Safe        | ✓               | ✓          | **✗**       | ✓        |
| Drain       | ✗               | ✗          | ✓           | ✗        |

**Enforcement (runtime, not just UI)**: the monitor `onAcquire` suppresses new automatic acquisition
when `!allowsNewAcquisition` (Paused/Maintenance/Drain); the stored-plan `workbench.executePlan` job is forced **plan-only**
and the M4B transform refuses to recycle originals when `!allowsDestructive` (Safe). The Safe-Mode
banner is a `role="status"`/`aria-live` region, visually unmissable. Mode changes preview their impact
before confirmation.

## Attention Inbox (`AttentionInbox`, migration 0028)

`attention_incidents` — a **deduplicated** operational model. `raise({fingerprint, …})` increments ONE
open incident (occurrences + first/last seen) instead of spamming N notifications (the ComicVine-
degraded anti-pattern). `resolve` / `snooze` / `recover` (auto-resolve when the condition clears);
`list`/`counts` by state + severity. Actions (`retest`/`resolve`/`snooze`) invoke existing
functionality — never hidden one-off repair code.

## Health Coach (`HealthCoach`)

Structured diagnosis of known problems (unhealthy integrations, missing path mappings) from real
evidence (integration health, download-client settings): **problem / likely cause / impact / data safety
/ evidence / attempted / recommended / retest**, plus a low-risk guided-repair action where
deterministic. Destructive repair is never auto-classified low-risk. The `operations.sweep` job
(scheduled every 10m) reconciles findings into the Attention Inbox and auto-resolves cleared ones.

## Change Planner (`ChangePlanner`, migration 0028)

`planRootChange` returns an **honest** impact: affected entities/files (known), estimated ops (estimated),
cross-device data movement (**unknown** until topology is probed — never a fake exact figure), and
rollback possibility stated up front. `recordChange` writes `config_changes` with a **monotonic config
version** + before/after + rollback plan; historical decisions reference the version active at the time.
Bulk EXECUTION routes through the existing workbench/File-Operation-Journal paths.

## Routes

`GET/PUT /operations/mode` (+ `/mode/preview`), `GET /operations/attention` (+ `/:id/resolve|snooze|
action`), `GET /operations/health` + `POST /operations/health/sweep`, `POST /operations/changes/plan-root`
plus `GET /operations/changes` + `POST /operations/changes/apply`.

## Tests & gates

Operations services (SQLite + PostgreSQL): mode semantics/transitions, Attention dedup/snooze/recover/
counts, Health-Coach integration diagnosis, Change-Planner impact + version history. Server E2E: mode
transitions with impact, **Safe-Mode forces stored-plan Workbench execution to plan-only (no file
moved)**, integration outage → one grouped incident → resolve, honest change plan. Migration 0028 on
SQLite + PostgreSQL 17.

## Gates / residuals

- `OPERATIONS_UI_BROWSER_REVIEW: BLOCKED — Chrome extension not connected` (web builds + typechecks;
  markup is a11y-sound; live keyboard/contrast/mobile pass deferred).
- Notification-provider wiring to the incident model (opened/escalated/resolved, quiet hours/digests) is
  the remaining step.
- Change-plan bulk execution reuses the workbench/journal (planned + versioned here).
