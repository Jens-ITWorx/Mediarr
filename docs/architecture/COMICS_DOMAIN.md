# Comics Domain (M23, Mylar3-class)

Comics are the proof that Mediarr's foundations **compose**: the whole domain is built from the
identity graph, the metadata orchestrator/governor, the File Operation Journal, the MonitorEngine,
the NamingEngine, the indexer/Hunt machinery and the durable JobEngine — with **no comics-specific
infrastructure**. `packages/comics` adds domain shape and archive tools; everything else is reused.

## Canonical model (ComicVine is evidence, never the model)

The canonical model lives on the **identity graph** (migration 0018, replacing the M09 stub):

- **Series** = a `comic-series` identity + `comic_series` row (title, publisher, start year, status,
  monitor flags, root folder).
- **Issue** = a `comic-issue` identity + `comic_issues` row. The issue **identifier is a raw
  string** (`1`, `1.5`, `-1`, `½`, `Annual 2`) with a derived **sort key** and `issue_kind`
  (numbered/annual/special/one-shot/collected/named) and `edition_type`
  (single/annual/one-shot/tpb/hardcover/omnibus). Nothing is coerced to an integer.
- **Story arcs** and **reading lists** (incl. imported `.cbl`) use a resolved-or-descriptor
  membership: an item points at an issue identity, or carries a `(series, issue identifier)`
  descriptor so a collection is complete before every issue exists — descriptors resolve to
  identities as issues appear.

ComicVine ids are recorded as **external aliases (evidence)**, never the primary identity. Manga is
a **separate** domain path (AniList-preferred) and is untouched by M23.

## Issue identifier ordering

`parseIssueIdentifier` (`issue-identifier.ts`) yields `{ raw, display, number|null, suffix, kind,
sortKey }`. The sort key orders a series naturally:
`-1 < 0 < ½ < 1 < 1.5 < 2 < … < Annuals < Specials < Collected < Named`. This is the single source
of truth for issue ordering, wanted/missing lists and dedupe.

## Provider-degraded metadata (composition: MetadataProvider)

`ComicMetadataService.enrichSeries/enrichIssue` refreshes through the shared **MetadataOrchestrator**
for the `comic` domain (ComicVine via the governed + resilient contract). Winning, **non-locked**
fields are copied onto the domain rows. The domain is fully usable with local/manual data: when
ComicVine is unconfigured/down the refresh reports it **skipped** (not failed) and the rows are left
unchanged — never blanked. Manual field locks always win.

**HTTP vs payload status:** the ComicVine adapter's `RateLimitError` carries a `source`
(`http-transport` vs `provider-payload`) and `statusCode`, so ComicVine's in-body `status_code: 107`
(returned with HTTP 200) is never conflated with an HTTP transport status in telemetry/backoff.

## Monitoring (composition: MonitorableSource)

`ComicSeriesMonitorProvider` implements the M26 `MonitorProvider` contract and is registered on the
**one** `MonitorEngine`; `monitor.tick` drives comic series exactly like podcasts/YouTube/artist
feeds — **no comics-specific scheduler**. Discovery is provider-**agnostic** via `ComicIssueSource`;
`ComicVineIssueSource` is one implementation (evidence only). A source that cannot discover (e.g.
ComicVine unconfigured) surfaces an error the engine records against the source, while the existing
library stays fully usable. Upcoming/weekly-pull behavior = future-direction discovery over the
durable cursor.

## Archives — safe, journaled, non-destructive (composition: File Operation Journal)

`archive.ts` handles **CBZ** natively (adm-zip) and **CBR** by delegating extraction to an
**external `unrar`/`7z`** via an injectable `RarExtractor` — Mediarr bundles **no** RAR code
(licensing), and degrades gracefully (a clear result, never a crash) when no tool is configured.

- `validateArchive` — integrity: opens, rejects unsafe entries (zip-slip), decompresses image
  pages to catch corruption, confirms ≥1 page.
- `readComicInfo` — parses embedded `ComicInfo.xml` (issue Number kept a string; unknown fields
  preserved lossless).
- **CBR→CBZ conversion** (`convertCbrToCbz`) and **ComicInfo write-back** (`stageComicInfoUpdate`)
  are **dry-runnable, validated and NON-DESTRUCTIVE**: a new archive is built + integrity-checked in
  **staging** first; the original is never touched. `finalizeArchive` then places the validated
  result through `planImport` + `ImportExecutor` (the **File Operation Journal**) and only then
  soft-deletes the original via the **RecycleBin** (reversible) — never a hard delete. `planCbrToCbz`
  is the dry-run.

## Import + naming + wanted (composition: Storage + Naming + Hunt)

- **Existing-library import**: the `comics.library-scan` job walks a root, registers on-disk
  archives as `file_assets` (storage identity), and `scanComicFile` derives series/issue identity
  from `ComicInfo.xml` (preferred) or the filename (fallback). `importScannedComic` find-or-creates
  the series, upserts the issue, and links the file — composing storage + the repository + the
  identity graph. No provider required.
- **Naming**: `NamingEngine.comic()` + `COMIC_TOKENS` (padded numeric issues; non-numeric
  identifiers verbatim; series-year folders).
- **Wanted/missing**: `recomputeWanted` (monitored + no file) is the attention list the Hunt engine
  consumes; exposed at `GET /comics/series/:id/wanted`.
- **Durable recovery**: acquisition + import reuse the JobEngine's lease/retry/recovery and the
  journal's crash-safe execution — failed downloads and interrupted imports recover through the same
  machinery as every other domain.

## API

`routes/comics.ts`: series/issues CRUD, monitored toggle, `refresh` (provider-degraded), `wanted`,
`reading-lists/import-cbl`, `archive/convert-plan` (dry-run), `library-scan` (enqueue). E2E:
`apps/server/src/comics-e2e.test.ts` proves the composition with **no provider configured**.

## Tracked residuals (honest scope)

The domain model, archive safety, ComicInfo, metadata (provider-degraded), monitoring, collections,
existing-library import and naming are **functional + tested**. Remaining, tracked (not claimed
complete):

- **Comic-release indexer search/grab E2E** — the wanted/missing list and the composition points
  exist; full search of comic releases via the indexer planner (comic categories) and grab→import of
  downloaded comic archives reuse the existing Hunt/acquisition/download machinery but are not yet
  wired end-to-end for the comic category. Tracked with M22/acquisition.
- **Comic manual-import/repair workbench** — manual issue upsert + file link exist via the API; a
  full manual-import/repair workbench is the general M30 workbench, tracked there.
