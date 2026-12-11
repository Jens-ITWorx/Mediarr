# ADR 0007 — Domain-agnostic identity matching in the shared Release Intelligence

Date: 2026-08-25 · Status: accepted

## Context

The `DecisionEngine` (Release Intelligence) was built for video: it matched a release to a target
by title + year + season/episode/absolute/air-date and gated on a video **quality ladder**
(Unknown/allowed/upgrade/cutoff). Closing comic acquisition (M23.1) — and, next, Soulseek/music
(M22) — needs the SAME engine to make decisions for non-video domains whose identity is
fundamentally different (comic **series + raw issue identifier** or **pack coverage**; music
**artist + release-group + track completeness**) and which have **no video quality ladder**.

The owner constraint is explicit: do **not** fork a `ComicSearchEngine` / comic scoring
infrastructure; compose the existing Release Intelligence, and "if a core abstraction is too narrow,
improve the abstraction cleanly and document the ADR."

## Decision

Make the `DecisionEngine` **domain-agnostic for identity** via an optional `DomainMatcher`:

```ts
interface DomainMatcher {
  matchIdentity(parsed, rawTitle, target): { ok; reason?; evidence? };
  nonVideo?: boolean; // documents/audio: skip the video quality ladder
}
```

- When a matcher is supplied, it **replaces** the built-in title/season/episode identity check and
  may attach `evidence` (e.g. pack coverage) surfaced on the candidate for the Decision Inspector.
- `nonVideo: true` bypasses the quality classification + allowed/upgrade/cutoff gating; **format
  score, size limits, seeders and the delay profile still apply** (they are format-agnostic).
- When **no** matcher is supplied the engine behaves **exactly as before** — every existing
  movie/series/anime test passes unchanged.

Domains supply their own matcher (the "domain-specific matching and metadata semantics" the owner
asked domains to provide). Comics: `comicIssueMatcher` / `comicPackMatcher` in `@mediarr/comics`.
The engine keeps ownership of parsing, format scoring, policy, ranking and the persisted
`DecisionSnapshot` — so there is ONE Release Intelligence across every domain.

## Consequences

- One decision engine, one snapshot format, one Decision Inspector — comics (and next Soulseek)
  compose it instead of forking parallel infrastructure.
- The engine stays lean: no `if (domain === "comic")` branches leak into scoring/policy; the only
  domain seam is the injected matcher.
- Raw issue identifiers (`1.5`, `-1`, `½`, `Annual 1`) are matched by domain semantics and never
  coerced to integers; the issue sort key remains an ordering-only concern.
- Future domains (music/books) reuse the same seam; M22 will add a Soulseek/music matcher here.
