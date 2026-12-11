# ADR 0005 — Edition and Representation are separate first-class concepts

Date: 2026-08-25 · Status: accepted (owner-directed architecture requirement)

## Context

The owner requires first-class multi-version media: simultaneous 2160p/1080p slots,
representation-specific quality profiles, root folders and acquisition routing, Seerr mapping
to representation profiles, and media-server multi-version publishing. Radarr/Sonarr achieve
4K only by running a SECOND instance (separate database, separate config) — a well-known pain
point. Mediarr must model this natively.

The current schema has `movie_editions` (Theatrical/Director's Cut) with a flat
`movie_edition_files` link. Overloading "edition" to also mean "resolution tier" would conflate
two orthogonal axes and break as soon as a user wants a Director's Cut in BOTH 4K and 1080p.

## Decision

Model two orthogonal axes:

- **Edition** = content variant (existing concept; unchanged).
- **Representation** = technical rendition slot of an edition at a quality tier (NEW).

A **Representation Profile** defines the slots an item should maintain; each slot carries its
own quality profile, root folder and client routing. Representations are the canonical
file-attachment point going forward; existing edition/episode file links are backfilled into a
"default" representation so nothing regresses. Full design in
`docs/architecture/REPRESENTATION_MODEL.md`.

## Consequences

- New tables (migration 0013): `root_folders`, `representation_profiles`,
  `movie_representations`/`episode_representations` + their file links; nullable
  `representation_profile_id` on movies/series.
- Acquisition, Hunt, RSS and the decision snapshot become slot-aware (R2). Naming and
  media-server publishing become representation-aware (R3). Seerr gains a 4K persona bound to a
  representation profile (R4).
- Root folders become a real entity; the M12 library roots seed the defaults.
- Category/tag derivation becomes `{domain}`/`{representation}`-aware for client routing and
  ownership reconciliation.
- Single-representation setups (the default profile = one slot) behave exactly as today — this
  is additive, opt-in complexity.

## Alternatives rejected

- **Second Mediarr instance for 4K** (the *Arr approach): explicitly what we are replacing;
  duplicates database/config/credentials and can't share identity or decisions.
- **Quality profile "allowed multiple"**: a profile that permits several qualities gives ONE
  best file, not simultaneous maintained versions with independent roots/routing.
- **Edition-per-resolution**: conflates content and rendition; breaks on Director's-Cut-in-4K.
