# Donor Behavioral Fixtures

Regression evidence captured in M00 by **executing** the frozen AoNarr donor code (or verbatim
db-decoupled copies of it) before any donor implementation is replaced. New Mediarr
implementations must either reproduce this behavior or break it **deliberately**, with the
divergence recorded in the decision log and reflected in these fixtures' successor tests.

The fixtures are frozen: the capture harness and reference snapshot are not part of this
repository, so change them only together with the successor tests that justify the change.

## Catalog

| Fixture | Captures | Method |
|---|---|---|
| `donor/release-parser.json` | `parseReleaseTitle()` over 41 curated titles (movies/series/anime/music/traps) | direct donor execution |
| `donor/release-episode-matching.json` | `releaseMatchesEpisode()` for single/multi/range/pack/movie cases | direct donor execution |
| `donor/naming-templates.json` | `renderTemplate()` + `DEFAULT_SHAPE_TEMPLATES`, incl. sanitization gaps | direct donor execution |
| `donor/custom-format-matching.json` | condition-group semantics (OR-in-group, AND-across, negate, all 8 types) | verbatim copy, db-decoupled |
| `donor/quality-order.json` | default quality ladder, rank semantics, `pickBestAllowedQuality()` | verbatim copy, rank = seed index |
| `donor/import-candidate-scoring.json` | importer token-overlap score math + 0.4 acceptance threshold | verbatim copy of pure score math |
| `donor/media-types.json` | complete 12-domain model: shapes, provider chains, categories, extensions, grouping | direct donor execution |
| `donor/provider-endpoints.json` | every external API endpoint the donor calls, by provider | source extraction |

## Donor defects deliberately preserved as evidence (do NOT reproduce in Mediarr)

These fixtures record donor behavior that is **wrong** — they exist so Mediarr's replacements can
prove they fixed it, and so migration understands old data:

1. **First-year-wins year parsing** — `Blade.Runner.2049.2017…` parses year `2049`;
   title `2012` steals the year slot from the actual release year.
2. **`NxN` false positives** — `Rally.Movie.4x4.2015` parses as S04E04.
3. **Dotted season names invisible** — `Series.Season.3` parses no season at all
   (hint regex requires a space); `Season 4` sets `isFullSeason` with `seasonNumber: null`.
4. **No absolute/anime numbering** — `One.Piece.1071` and `[SubsPlease] … - 24` parse no episode;
   bracket-style release groups are not detected.
5. **No daily-date episodes** — `Daily.Show.2024.03.15` parses only a year.
6. **No filesystem sanitization in naming** — `Mission: Impossible (1996)` renders with a colon
   (invalid on Windows/SMB); missing template vars render as empty string, producing `Title ()`.
7. **Season pack without parsed season number can never match a wanted episode**
   (`Full.Season.Pack.Complete…` + S01E01 → false).
8. **Cutoff fallback exceeds cutoff** — when no candidate is at/below cutoff,
   `pickBestAllowedQuality` picks the highest-ranked allowed candidate (e.g. Remux-2160p on a
   WEBDL-1080p cutoff). Sonarr/Radarr treat cutoff as an upgrade stop, not a grab ceiling, so this
   needs an explicit Mediarr policy decision, not silent inheritance.
9. **Fuzzy import identity** — download resolution is directory-walk + token overlap with a 0.4
   threshold, ties broken by file size. Mediarr replaces this with deterministic client-job
   identity (M04); the fixture exists to build the migration-era fallback matcher and its
   review-queue behavior.

## Known fixture gaps (deferred, with owner milestone)

- **Live provider response fixtures** (TMDB/MusicBrainz/etc. JSON shapes): need credentials/network;
  captured at each adapter's implementing milestone from official APIs (M02/M09). Endpoint
  inventory already recorded here.
- **Indexer protocol fixtures** (Torznab caps/search XML): M06, from real trackers/Prowlarr
  definitions plus donor `indexerClient.ts` behavior.
- **Download client fixtures** (qBittorrent/SABnzbd API sequences): M05, against disposable
  containers (Docker available in this environment).
- **Subtitle provider fixtures**: M10 (donor surface is a single OpenSubtitles v1 client — thin).
- **ffprobe/media-truth fixtures**: M04/M09 (ffprobe not on PATH in this environment; use container).
- **Donor DB migration fixtures** (populated 40-table SQLite file): M14 builds these from a donor
  schema seed, since no real user database ships with the foundation.
