# Audiobooks + Audiobookshelf Publishing — Architecture (M39)

Audiobooks are a **first-class domain**, not "books with audio files". Package `@mediarr/audiobooks`;
migration `0023_audiobooks`; shared `AudiobookshelfPublisher` in `@mediarr/integrations`.

## Domain model

```
Author ── Work ─┬─ (ebook edition)            book_editions        (sibling, M09)
                └─ Audiobook Edition           audiobook_editions   (Mediarr identity)
                     ├─ Narrator(s)            audiobook_narrators
                     ├─ Chapter(s)             audiobook_chapters   (logical, per-edition)
                     └─ Representation          audiobook_representations
                          └─ Part(s)/Disc/Track audiobook_parts → file_assets
```

- **Author → Work → Edition**, reusing the existing `authors`/`works` (M09). An ebook and an audiobook
  of the same Work coexist as sibling editions.
- **Edition is a Mediarr identity** (`media_identities` kind `audiobook-edition`), so ISBN /
  Audible-ASIN / Amazon-ASIN / provider ids are **aliases/evidence** on the identity graph, never the
  primary key. Multiple audiobook editions of one Work (different narrator/language/abridged)
  legitimately coexist; `findDuplicateEdition` detects a true duplicate (same work + narrator-set +
  language + abridged).
- **Edition ≠ Representation.** A different narrator is a new *edition*; a multi-file MP3 source and a
  derived single M4B of the same narration are two *representations* of one edition. Parts belong to a
  representation; chapters are logical (shared across an edition's representations).

### Identity (`identity.ts`)

`AudiobookIdentifier { type, value, provider }` → `aliasesFromIdentifiers` places each on a distinct
namespace (`isbn`, `audible.asin`, `amazon.asin`, `openlibrary.work`, …) — an **audiobook ASIN is kept
separate from an ordinary book ASIN**. `mergeRespectingLocks` ensures **manual metadata locks always
win** over provider evidence.

## Media Truth for audio (`probe.ts`)

A dedicated ffprobe read (`-show_chapters` + format tags + cover) yields the **measured** container/
codec, embedded chapters, tags and artwork — from the bytes, never the extension. `audioFamily()` +
`extensionMatchesTruth()` catch a misleading extension (an `.mp3` that is really AAC, an `.m4b` that is
really MP3). The runner is injectable (fixtures in tests, container ffprobe in prod). Detection is
capability-based (m4b/mp3/m4a/aac/opus/flac/…), never an extension assumption.

## Multi-file correctness (`resolver.ts`)

Deterministic ordering, **never lexicographic alone**: embedded disc/track wins → structured filename
evidence (`Disc/CD`, `Part/Track`, `N of M`, year-aware trailing integer) → a lone file is trivially
part 1 → otherwise flagged ambiguous. The resolver reports **missing** parts (gaps + short count vs
provider/`N of M` evidence), **duplicate** parts (same disc/part), per-part + total duration, and
**completeness** against the edition's expected timeline (tolerant band). An incomplete/inconsistent
set is surfaced for review, not imported.

## Chapters (`chapters.ts`)

Structured, per-edition, with source (`embedded`/`provider`/`manual`), `locked`, provenance.
`validateChapters` flags order/overlap/timeline/empty-title problems (flags, never silent fixes).
`applyChapterEvidence` enforces the rule: **manual input replaces + locks; provider/embedded evidence is
refused when a manual lock is present** — a background chapter lookup can never clobber a correction.

## Representation-aware import (`pipeline.ts`)

```
staged files → Media Truth per file (readable audio + extension matches bytes)
  → resolver (order / missing / duplicate / completeness)
  → [incomplete/inconsistent → representation "incomplete", parts marked → REVIEW]
  → journaled import (planImport/ImportExecutor/reconcile) — no direct mover
  → representation + parts (linked file_assets) → status "filled"
  → embedded chapters adopted (respecting manual lock)
  → sidecars (OPF/NFO/desc.txt) + cover placed in the book folder
```

## Optional M4B generation (`m4b.ts` + `transform.ts`)

**Never mandatory.** A normal, verifiable transformation:

```
source files → staged ffmpeg merge (concat demuxer + ffmetadata chapters/tags/cover)
  → Media Truth on the OUTPUT (readable audio, mp4 container, duration within tolerance, chapters present)
  → [validation-failed → sources UNTOUCHED, nothing committed]
  → journaled commit of the generated single-file representation (source "generated")
  → ONLY THEN, by explicit policy, recycle the sources (RecycleBin) + drop the source representation
```

ffmpeg is invoked **only** via a safe argv spawn (`shell:false`); the concat list escapes quotes.
Provenance is preserved on the generated representation: source files/rep, ffmpeg version, options,
timestamp, output SHA-256 checksum, chapter source. Originals are never destroyed before the M4B
verifies; the source representation is left intact unless recycling is explicitly requested (so an
upgrade never destroys another valid representation).

## Naming (`@mediarr/naming` `audiobook()`)

Audiobookshelf groups book items by **folder**. The folder template may contain `/` to produce nested
levels (`Author/Series/Book`, or `Author/Book` when `{Series}` is empty) — fully user-configurable, not
a hardcoded ABS convention. Tokens: Author, Series, SeriesPosition, Title, Subtitle, Narrator, Year,
Language, Isbn, Asin, Part, Disc. Multi-file parts use `{Title} - Part {Part:000}`.

## Sidecars (`sidecars.ts`)

Deterministic local metadata so ABS needs no external lookup: `metadata.opf` (Calibre-style, with
identifiers + series), `desc.txt`, `audiobook.nfo`. All user text is XML-escaped against hostile
author/title/narrator names.

## AudiobookshelfPublisher — ONE shared publisher (`@mediarr/integrations/audiobookshelf.ts`)

Media-type-aware (`book` + `podcast`) — there is **no** PodcastAudiobookshelfService /
AudiobookAudiobookshelfService. It closes the M38 podcast publishing residual: the same publisher
publishes a podcast episode to a podcast library.

- **Auth**: server-to-server API key (`Authorization: Bearer`), never a deprecated account token; the
  key is only ever a header (never a URL/query) and is redacted on read.
- `test()` — reachability + auth reported separately; version best-effort from `/status`.
- `libraries()` / `librariesOfType()` — distinguishes book vs podcast via `mediaType`.
- `mapPath()` — Mediarr root ↔ ABS-visible path (longest-prefix mapping).
- `publish({ mediarrPath, mediaType })` — map → locate the library whose folder contains the path →
  targeted `scan` → reconcile the item. The **caller guarantees final journaled placement is complete
  and stable** before publishing (ABS's watcher must never see a half-written multi-file item).
  **Idempotent**: a republish re-scans and updates in place — **never delete/re-add** (which would
  disturb ABS library identity and reading progress). Mediarr owns acquisition/truth/organization/
  lifecycle; ABS owns playback/progress/presentation, and Mediarr never delegates identity truth to
  ABS's metadata providers.

Wiring: registered in the integrations `clientFor` factory (kind `audiobookshelf`); the runtime
`audiobooks.publish` / `podcasts.publish` jobs construct it from the stored integration and publish the
completed folder via `SafeHttpClient` (SSRF allow-list).

## Reusable Representation UI (closes the M21 residual)

`SharedRepresentationState` (server) + `RepresentationPanel` (web) are domain-agnostic. Movies were
refactored onto the shared component and audiobooks render through it; the status→tone mapping, row
anatomy and per-representation actions live once. Audiobook-specific detail (parts/narrator/chapter
context) rides in `detail` without forking the business logic.

## Runtime & routes

Jobs: `audiobooks.import`, `audiobooks.m4b`, `audiobooks.publish`, `podcasts.publish` (idempotency-
keyed). Routes: `GET/POST /audiobooks`, `GET /audiobooks/:id`, `GET /audiobooks/:id/representations`
(shared contract), `POST /audiobooks/:id/import`, `GET/PUT /audiobooks/:id/chapters` (manual lock),
`POST /audiobooks/:id/representations/:repId/m4b`, `POST /audiobooks/:id/publish`. The extractor
runners (ffprobe/ffmpeg) are injectable for tests.

## Tests & gates

`@mediarr/audiobooks` (35): probe/resolver/chapters/identity/sidecars/naming/m4b pure logic; repository
(both dialects) — edition model, narrators, aliases, duplicate detection, ebook+audiobook siblings;
pipeline acceptance (single M4B, multi-file MP3, multi-disc, missing→review, misleading-extension→
rejected, corrupt→rejected); transform (generate + preserve source, validation-failed untouched,
recycle after commit); security. `@mediarr/integrations` ABS (9). Server E2E (4). Migration 0023 on
SQLite + PostgreSQL 17.

## Residuals / gates

- `AUDIOBOOKSHELF_LIVE: BLOCKED — connection configuration unavailable` (no ABS instance; mock/contract
  covered; not counted as a functional pass).
- `AUDIOBOOK_UI_BROWSER_REVIEW: BLOCKED — Chrome extension not connected in this environment` (web
  builds + typechecks; real server served a seeded edition; data-populated browser a11y audit deferred).
- Provider chapter/metadata adapter (Open Library / Audible) — contract-ready, not wired to a live
  provider. M4B job resource-class governance. Manual-import via the generic M30 workbench.
