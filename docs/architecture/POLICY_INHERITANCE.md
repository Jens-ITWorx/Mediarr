# Hierarchical Policy Inheritance — Architecture (M27)

A generic, **entity-agnostic** policy layer. Engine: `@mediarr/domain/policy.ts`
(`resolveEffectivePolicy` + `PolicyRepository`). Migration: `0024_policy_layer`. API:
`apps/server/src/routes/policy.ts`.

## Scope chain

```
Global → Domain → Library → Source → Tag(s) → Entity → Edition → Representation
```

`SCOPE_ORDER` fixes the precedence (most-general → most-specific). The engine **never knows the concrete
entity tables** — a caller builds the scope chain for an item (a list of `{scopeType, scopeId}` nodes;
tags may be many) and asks the resolver. This keeps the layer foundational and reusable across every
domain (movies, audiobooks, creator, …). Creator media already has its own overlapping-source resolver
(M28); this is the general policy-field layer that sits above quality/representation/monitoring config.

## Resolution (`resolveEffectivePolicy`)

Assignments are partial **policy documents** (`Record<field, value>`; an absent field inherits). They
are grouped by scope level and applied general → specific:

- **Inheritance / override**: a more-specific scope's field overrides a less-specific one; an absent
  field inherits.
- **Reset-to-inherited**: a field set to the `INHERIT` sentinel (`{$inherit:true}`) is a no-op at
  resolution (reverts to the inherited value) but is stored distinctly so the UI can show "explicitly
  reset" vs "never set". The repository `resetField` removes an override entirely.
- **Provenance**: every resolved field records `{value, scopeType, scopeId, assignmentId, version}`.
- **Conflict detection**: two **same-level** assignments (e.g. two tags) that set one field to
  *different* values are recorded as a conflict and broken deterministically by `priority` then
  `scopeId`. Cross-level differences are normal inheritance, not conflicts.
- **Conditional application**: an assignment may carry `conditions` (`[{path, op, value}]`, AND) that
  are evaluated against an entity context; a failing assignment is skipped (and reported in `chain`).
- **Versioning**: the effective policy carries the contributing `versions` map and a deterministic
  `policyVersion` (sha1 of the sorted `id:version` set). A historical decision stores this so it retains
  the exact policy version used at that moment.

## Persistence (`PolicyRepository`, migration 0024)

- `policy_assignments` — one partial document per scope node (`unique(scope_type, scope_id)`), with
  `conditions`, `priority`, `version`, `enabled`.
- `policy_templates` — named presets applied onto any node.
- `policy_revisions` — append-only audit of every field change (policy provenance over time).

Operations: `setFields` (merge + version bump + audit), `resetField`, `setEnabled`, `bulkAssign`,
`assignmentsForChain`, `resolveForChain`, `simulate` (hypothetical overrides, non-persisting),
`createTemplate` / `applyTemplate`, `revisions`.

## API

`POST /policy/effective` (Inspector: resolve a chain + optional context), `POST /policy/simulate`,
`PUT /policy/:scopeType/:scopeId` (set/override), `DELETE /policy/:scopeType/:scopeId/fields/:field`
(reset), `GET|POST /policy/templates`, `POST /policy/bulk`.

## Tests & gates

15 tests: pure resolver (inheritance, override, reset, provenance, same-level conflict + agreement,
conditional, deterministic versioning), condition operators, and `PolicyRepository` on SQLite +
PostgreSQL (set/merge/version/audit/resolve, reset, simulate-non-persist, templates, bulk) + the server
Effective-Policy-Inspector API. Migration 0024 on SQLite + PostgreSQL 17.

## Residual (M27 completion)

- Effective Policy Inspector **UI panel** (renders provenance + conflicts + simulation) — API is ready;
  the web panel is the remaining slice.
- Conflict-resolution UX and richer conditional-policy authoring in the UI.
- Wiring existing domain configs (quality/representation/monitoring) to READ through the resolver is a
  follow-up integration per domain (the engine + API + storage foundation is in place).
