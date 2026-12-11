# Seerr Compatibility Contract — v2 (catalog qualification 2026-11-01)

For a migrated single-copy Radarr or Sonarr library, configure Seerr with URL
base `/compat/radarr-library` (token scope `compat:radarr-library`) for movies
or `/compat/sonarr-library` (token scope `compat:sonarr-library`) for series.
Select the quality profile returned by that server and its canonical library
root. The numeric profile ID belongs to Mediarr. An eligible quality policy has
exactly one domain setup with a single required `default` slot at that root. The
API rejects conflicting existing assignments and ambiguous profile selections.
The ordinary and 4K dual-copy endpoints retain their HD and UHD slots.

An administrator can prepare a token for one library under Account → API tokens
while Mediarr is in Observe. In Seerr, test the new service as a non-default
server for the pilot and choose the imported profile and library path reported
by Mediarr. Keep its bulk synchronization off for a single-title pilot.

Observe blocks movie mutations. For a new title in Partial, review its TMDB ID,
title, year, quality and setup against the movie root before activation. A
matching Seerr add consumes that approval in the same transaction that creates
the library entry. Subsequent work is restricted to its ordinary pinned slot.
Open Migration → Migration takeover → Partial → Movies → New request from Seerr
to prepare this review. A verified recent backup and exclusive control of the
selected destination are required. For availability, read back the Mediarr
default-slot file and the actual Seerr status after the media server indexes it.
For an existing movie Seerr can send a single
`MoviesSearch` command for a monitored movie and default slot already selected
in the reviewed scope. The command uses the same acquisition guard as a search
from the takeover screen. File availability comes from the linked default-slot file.

Fresh Series lookup returns an identity-verified season catalog through Mediarr's configured
TMDB provider, including specials and unmonitored season flags. Seerr builds its selected-season
POST from this catalog; an empty successful stub silently loses the selection. Missing credentials,
an unavailable/empty catalog or ambiguous identity now fail explicitly before adding the Series.
Known library titles continue to use the local, persona-scoped catalog. Lookup remains read-only:
it creates no identity, monitoring wish, job or media operation. Configure the owner's TMDB credential
under Integrations → Metadata providers; no bundled Seerr credential is extracted or reused.

Exact cross-provider lookup uses TMDB's documented [Find by ID](https://developer.themoviedb.org/reference/find-by-id)
with the TVDB external source, then checks the returned Series identity and season catalog.
Read-only provider fixtures and actual unforked Seerr acceptance are separate evidence from the
optional live TMDB credential smoke test.

Source of evidence: official Jellyseerr repository (`fallenbagel/jellyseerr`, `develop`),
`server/api/servarr/{base,radarr,sonarr}.ts` — the actively maintained Seerr lineage; MIT
licensed; only contract facts were taken, no code. Overseerr shares the same client lineage.

**Persona mount points** (outside `/api/v1`, no session auth):

- Radarr persona: `/compat/radarr` → Seerr's Radarr settings use hostname/port of Mediarr with
  URL Base `/compat/radarr`.
- Sonarr persona: `/compat/sonarr` → URL Base `/compat/sonarr`.

**Auth**: Seerr sends the API key as `apikey` query parameter and/or `X-Api-Key` header
(varies by lineage/version). The gateway accepts **both**, validated against a scoped
Mediarr API token (`compat:radarr` / `compat:sonarr`). Never the master session.

## Endpoints Seerr calls (both personas unless noted)

| Method | Path | Notes |
|---|---|---|
| GET | `/api/v3/system/status` | reads `version`, `urlBase`; Sonarr `version` ≥4 disables language-profile handling |
| GET | `/api/v3/qualityProfile` | `[{id, name}]` — numeric ids MUST be stable across restarts |
| GET | `/api/v3/rootfolder` | `[{id, path, freeSpace, totalSpace, unmappedFolders[]}]` |
| GET | `/api/v3/tag` | `[{id, label}]` |
| POST | `/api/v3/tag` | body `{label}` → `{id, label}` |
| PUT | `/api/v3/tag/{id}` | update label |
| GET | `/api/v3/queue?includeEpisode=true` | `{records: QueueItem[]}` |
| POST | `/api/v3/command` | Radarr `{name:"MoviesSearch", movieIds:[]}`; Sonarr `{name:"MissingEpisodeSearch"\|"SeriesSearch", seriesId}` |

### Radarr persona

| Method | Path | Notes |
|---|---|---|
| GET | `/api/v3/movie` | full library, availability scan reads `id, tmdbId, hasFile, monitored, title, titleSlug` |
| GET | `/api/v3/movie/{id}` | numeric compat id |
| GET | `/api/v3/movie/lookup?term=tmdb:{id}` | MUST return non-empty: library match (with `id`>0) or a stub with `id: 0` — Seerr branches add-vs-update on `id` |
| POST | `/api/v3/movie` | `{title, qualityProfileId, titleSlug, minimumAvailability, tmdbId, year, rootFolderPath, monitored, tags[], addOptions:{searchForMovie}}` → RadarrMovie with `id` (Seerr stores it as externalServiceId) |
| PUT | `/api/v3/movie` | full movie + overrides (profile, tags merged, monitored, `addOptions.searchForMovie`) |
| DELETE | `/api/v3/movie/{id}?deleteFiles&addImportExclusion` | see file-safety note |

### Sonarr persona

| Method | Path | Notes |
|---|---|---|
| GET | `/api/v3/series` | seasons carry `{seasonNumber, monitored, statistics:{episodeFileCount, episodeCount, totalEpisodeCount, percentOfEpisodes}}` — Seerr computes availability from these |
| GET | `/api/v3/series/{id}` | |
| GET | `/api/v3/series/lookup?term=tvdb:{id}` | known local persona DTO or verified provider season catalog with `id:0`; missing/unavailable catalog returns 503, no match 404 |
| POST | `/api/v3/series` | `{tvdbId, title, qualityProfileId, languageProfileId?, seasons:[{seasonNumber, monitored}], tags[], seasonFolder, monitored, monitorNewItems?, rootFolderPath, seriesType, addOptions:{ignoreEpisodesWithFiles, searchForMissingEpisodes}}` |
| PUT | `/api/v3/series` | writes `monitored, tags, seasons[]` |
| GET | `/api/v3/episode?seriesId={id}` | reads `id, seasonNumber, monitored` |
| PUT | `/api/v3/episode/monitor` | `{episodeIds:[], monitored}` |
| GET | `/api/v3/languageprofile` | `[{id, name}]` — served for pre-v4 tolerance even though status claims v4 |
| DELETE | `/api/v3/series/{id}?deleteFiles&addImportExclusion` | see file-safety note |

## Mapping decisions (v1)

- **Numeric ids**: `compat_numeric_ids` table maps `resource_ref` ↔ app-allocated integer,
  stable forever (constitution: ids presented to Seerr must be stable).
- **Quality profiles** map to Mediarr quality_profiles rows; per-item profile selection is
  stored on the media row (`monitor_policy`).
- **Root folders**: the persona's configured library root with real free/total bytes.
- **Version claims**: Radarr persona reports `5.19.3.0`, Sonarr persona `4.0.10.0`
  (v4 ⇒ language profiles optional). Both include `"mediarr": true` marker field.
- **searchForMovie / searchForMissingEpisodes / commands** enqueue durable `acquire.search`
  jobs (trigger `auto`, fresh results) — never inline blocking searches.
- **DELETE with deleteFiles=true NEVER unlinks**: media files go to the journaled RecycleBin
  (verify-before-unlink), the library entry is unmonitored+removed. Constitution: destructive
  actions fail closed; a remote portal cannot authorize permanent deletion.
- **Movie lookup stubs** carry only the provider id; Seerr supplies real title/year in the add
  payload from its own metadata. New Series lookups require the season catalog described above.

Contract changes require updating this document's version and the fixtures in
`apps/server/src/compat.test.ts`, `compat-series-lookup.test.ts` and the opt-in
`seerr-live.test.ts` upstream acceptance.
