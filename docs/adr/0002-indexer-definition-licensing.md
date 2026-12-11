# ADR 0002 — Indexer definition runtime & catalog licensing (M06)

Date: 2026-08-24 · Status: accepted

## Context

Prowlarr's Cardigann-style YAML definitions (Prowlarr/Indexers repository) are the ecosystem's
de-facto indexer catalog. The repository is GPL-3.0; Mediarr's license is undecided and its
distribution must not be constrained by bundling GPL data. `LICENSE_COMPLIANCE.md` requires an
explicit decision before any third-party definitions ship.

## Decision

1. **Clean-room runtime, compatible schema.** Mediarr implements its own definition runtime
   against a Zod-validated schema whose *shape* is Cardigann-v11-compatible (schemas/formats as
   interoperability contracts; no Prowlarr code or YAML data is copied into this repository).
2. **No bundled catalog.** Mediarr ships ZERO third-party definitions. Users add definitions by
   (a) uploading/authoring local YAML files, or (b) configuring a remote definition source URL
   of their choosing. Fetching GPL-licensed YAML at the user's explicit request for their own
   use is the user's act, not Mediarr redistribution.
3. **Provenance always recorded**: source URL, fetch time, SHA-256 of every imported definition;
   re-imports diff by hash; removal/rollback supported.
4. Native Torznab/Newznab/RSS need no definitions and remain first-class — most private trackers
   and all Prowlarr/Jackett/NZBHydra users can proxy through those protocols immediately.

## Consequences

- Out-of-box tracker coverage relies on Torznab/Newznab endpoints (incl. an existing
  Prowlarr/Jackett as bridge) until the user imports definitions — an acceptable 1.0 posture
  that the onboarding flow must explain.
- The runtime's filter/selector subset is documented; definitions using unsupported features
  fail validation loudly with the unsupported feature named.
- Revisit trigger: if Mediarr later adopts a GPL-compatible license, bundling decisions can be
  reopened.
