# Mediarr Architecture Index

Canonical architecture documents, grouped by subsystem. This index is the navigation entry point for a
reviewer; each linked doc is the durable source of truth for its area (not duplicated here).

## Foundations

- [Metadata & Identity Foundation](./METADATA_IDENTITY_FOUNDATION.md) — permanent identity, aliases as
  evidence, field provenance/confidence/manual locks.
- [Provider Governance](./PROVIDER_GOVERNANCE.md) · [Fallback Matrix](./METADATA_FALLBACK_MATRIX.md) —
  resilient provider contract, request budgets, field-level fallback.
- [Representation Model](./REPRESENTATION_MODEL.md) — Entity → Edition → Representation → File (ADR 0005).
- [Hierarchical Policy Inheritance](./POLICY_INHERITANCE.md) — the ONE canonical policy engine (M27).

## Acquisition & monitoring

- [Soulseek Acquisition](./SOULSEEK_ACQUISITION.md) — slskd peer/file source (M22).
- [Comics Domain](./COMICS_DOMAIN.md) · [Podcasts](./PODCASTS.md) · [Creator/Web Media](./CREATOR_MEDIA.md) ·
  [Audiobooks](./AUDIOBOOKS.md) — domains composing MonitorableSource + the shared pipeline.
- [Durable Feed Catch-up + Release Push](./FEEDS_RELEASE_PUSH.md) — the external ingress boundary (M32).

## Storage, data safety & jobs

- [Torrent Data Ownership Graph](./OWNERSHIP_GRAPH.md) — physical ownership, "who needs these bytes?",
  ownership-aware deletion planning (M29).
- [Resource Governance](./RESOURCE_GOVERNANCE.md) — job-engine admission, workloads, leases, fairness
  (M31).
- [Manual Import & Repair Workbench](./IMPORT_WORKBENCH.md) — the generic cross-domain import surface
  (M30).

## Operations

- [Unified Operations Layer](./OPERATIONS_LAYER.md) — runtime modes, Attention Inbox, Health Coach,
  Change Planner (M35).
- [Multi-node / remote agents](./MULTI_NODE_AGENTS.md) — deferred design: agents as leased workers under
  the single control plane (TODO 362).

## Decisions

Architecture decision records live in [`docs/adr/`](../adr/README.md).
