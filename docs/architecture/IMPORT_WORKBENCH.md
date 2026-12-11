# Manual Import & Repair Workbench — Architecture (M30)

ONE generic, cross-domain workbench — never per-domain import screens. Package `@mediarr/workbench`.
It composes Identity Graph, Media Truth, Representation, Naming, Policy (M27), the Torrent Data
Ownership Graph (M29), Storage Topology and the File Operation Journal.

## Analyzer (`analyzer.ts`)

`CandidateAnalyzer.analyze(paths)` produces, per file, an evidence-rich `ImportCandidate`:

- **Media Truth** (`analyzeFile`) — real container/codec/duration/streams.
- **Cross-domain match** — the registered capability matchers run and the best (by confidence) is
  chosen; alternatives are retained for override.
- **Confidence as evidence** — each match lists its signals (title/year/season-episode/Media-Truth/
  duration/extension/track). A best `< 0.45`, or a near-tie with the runner-up, is marked `review`
  (with a reason) and gets **no destination** — never auto-imported.
- **Ownership** (M29) — `ownership.ownersOfPath` gives classification + owners; a torrent-owned source
  is `mustPreserveSource`.
- **Import strategy** — torrent-owned ⇒ `hardlink` (same device) / `copy` (cross-device); otherwise
  `move`.
- **Destination preview** — via the naming engine for the matched domain + library root.

## Matchers (`matchers.ts`)

Capability matchers, evidence-scored, composing `parseRelease`: `movie`, `episode`, `music`, `comic`,
`audiobook` (extensible to `book`/`podcast`/`creator`). A bare title is not evidence — a movie needs a
year or feature-length duration to be confident, so weak files fall to review. The registry is the ONLY
place domains plug in; there is no per-domain import engine.

## Planner (`planner.ts`)

- `buildPlan(mappings)` — a DRY-RUN preview (ops: mkdir/hardlink/copy/move; storage delta; warnings),
  never touching disk. A preserve-source `move` is downgraded to `hardlink`.
- `WorkbenchPlanStore.create(items)` captures the server-verified source/target evidence in an
  immutable durable plan.
- `WorkbenchPlanExecutor.execute(planId)` reloads and re-verifies that stored evidence before placing
  anything through the File Operation Journal. No production route or job accepts mappings to execute.

## Wiring

Runtime exposes analysis, dry-run planning and durable stored-plan operations (analyzer bound to the
ownership graph + domain→root map + injectable ffprobe). Filesystem execution runs only as the durable
`workbench.executePlan` job whose payload is a plan id. Routes: `POST /workbench/scan` (server-side
analysis, capped at 5000), `POST /workbench/plan` (ephemeral dry-run), `POST /workbench/plans`
(persist reviewed evidence), and `POST /workbench/plans/:id/execute` (Safe Mode → plan-only). The old
`POST /workbench/execute` client-mapping route and its job handler are absent. Web page `/workbench`
scans a directory, shows the evidence table (status/confidence/ownership/strategy/destination) with
status filters + selection, persists the reviewed plan, and executes by id.

## Repair mode

The same analyzer annotates candidates with a `repairReason`; repair reuses the one flow (unmatched /
wrong identity / wrong representation / broken hardlink / duplicate copy) rather than a separate Repair
app.

## Tests & gates

`@mediarr/workbench` (11): movie/episode/music/comic/audiobook analysis (closing the M23 + M39
manual-import residuals), ownership-aware strategy (torrent-owned → hardlink), ambiguous → review,
dry-run plan, safe mode, journaled execute with per-item isolation. Server E2E: scan → plan → journaled
execute + safe mode. Full server suite green.

## Gates / residuals

- `WORKBENCH_UI_BROWSER_REVIEW: BLOCKED — extension not connected` (web builds + typechecks; a
  data-populated browser + dense-data UX + a11y pass is a tracked follow-up).
- Client-side **virtualization** for very large batches (server-side analysis + the 5000/scan cap bound
  it today). Deeper per-domain override UI and metadata-provider enrichment on match are incremental.

## Reviewed plans are durable and immutable (M30.2)

The first cut let the client hand back a mapping list plus a hash of that same list — which proves
nothing, because the client can approve itself. Execution is now addressed by **plan id only**.

`WorkbenchPlanStore.create()` persists the reviewed plan (`workbench_plans` + `workbench_plan_items`,
migration 0045) together with the EVIDENCE it was judged against: source `(dev, ino, type, size)` read
via `lstat` (never following a link), target topology + device, target root, ownership expectation,
identity revision, representation target, multi-episode targets, chosen strategy and operation count.
`hashPlanItems()` covers only execution-determining fields, so a representation change is a different
plan.

`WorkbenchPlanExecutor.execute(planId)` re-verifies that evidence against the live system BEFORE any
effect. Divergence is a typed conflict — `SOURCE_CHANGED`, `SOURCE_MISSING`, `TARGET_EXISTS`,
`CROSS_FILESYSTEM`, `INSUFFICIENT_SPACE`, `OWNERSHIP_CONFLICT`, `REPRESENTATION_CONFLICT` — and ANY
conflict makes the whole plan `PLAN_STALE`: nothing executes, not even the clean items. An executed
plan is never re-executable.

**Strategy fidelity**: the operator reviewed a specific effect. A reviewed HARDLINK that would now
become a byte-doubling COPY is refused, not substituted (reflink is accepted — it does not double
bytes). A reviewed MOVE that would be performed some other way, or a COPY/HARDLINK that would consume
the source, is likewise refused.

## Registered roots — the workbench is not a file browser (M30.2)

Every caller-supplied path is resolved inside an explicitly registered root before it is touched
(`containPath`), on the REAL path so a symlink planted inside a root cannot reach outside it. Library
roots are writable import targets; unpack staging and the recycle bin are readable EVIDENCE and never
import targets (`containWritablePath`). `discover()` walks only inside a root, never follows a link
(it reports links as skipped evidence), and is depth/entry bounded, paginated and cancellable —
including re-proving containment of every directory named by a client-supplied cursor, so a forged
cursor is not an arbitrary-path read.

## Existing-library registration ownership proof

Metadata-evidenced existing-library registration (music, book, audiobook and comic), a regular
single-file ROM registration, and an already explicitly attached Podcast or Creator asset are
separate attachment paths, but a successful **apply** must leave the same ownership graph that later
repair and deletion planners consume. For both a new attachment and an unchanged existing one, the
service rechecks registered-root containment, regular-file status and exact `(device, inode, size,
link count, mtime)` evidence immediately before a serialized transaction calls
`OwnershipGraph.ingestLibraryFile`.
The graph checks that expected identity again before writing; a drift aborts the entire attachment and
claim transaction and reports the file for review. Re-registering an unchanged file restores a missing
claim without re-running metadata probing. If a file asset's formerly recorded library claim names a
different physical file, that historical claim is made inactive before planners read the graph, while
the current claim stays active.

This records evidence only: it does not move, copy, hardlink, delete or automatically adopt media.
Podcast and Creator discovery never infers feed/channel identity from a filename and cannot create a
new identity, asset or attachment. It may restore a claim only when an exact, already attached
`podcast_episodes.file_asset_id` or `creator_media.file_asset_id` survives the full identity fence;
unknown Podcast/Creator files remain review items. Directory-backed PC releases and multi-file
CUE-disc game releases remain unclaimed because those shapes have no one-file asset boundary that can
safely be projected into deletion planning.

## Restore/Rebuild ownership reconciliation

Restore/Rebuild is the recovery path for an already registered, domain-bound file asset; it must not
maintain a competing ownership upsert. During a non-dry-run repair, the service repeats its registered
root, regular-file and exact identity proof, then calls `OwnershipGraph.ingestLibraryFile` inside the
same transaction that restores inventory presence and records the audit event. The graph receives that
expected `(device, inode, size, link count, mtime)` identity and proves it again before changing any
claim. A changed, missing or non-regular source becomes `REPAIR_STALE` and rolls the entire selected
batch back.

The central graph's library-owner rule retains a prior claim for a different physical file as inactive
history while leaving the exact current physical-file claim active. The schema prevents duplicate
claims for the same `(physical file, owner kind, owner ref)`, so repair leaves one active current
library claim for a `file_asset`. This is DB-only reconciliation: it neither changes media bytes nor
auto-adopts an unbound file.

## Integrity-derived recovery discovery

The durable Library Integrity report is historical evidence, not an import authorization. Its
unregistered-media handoff is restricted to registered library roots. Movie, series/episode, comic,
book, audiobook and music findings can use a current domain-specific `CandidateAnalyzer`; selected
podcast, creator and single-file ROM findings remain explicit review-only evidence because filenames
cannot prove their durable identity. Root-specific supported types are checked both when Integrity
observes a candidate and when Workbench revalidates it; the series root maps to the episode matcher
and `.m4b` remains audiobook, not music.

The separate recovery-binding boundary never converts filename evidence into identity. For a current
podcast, creator, Comic Issue, audiobook-part or single-file ROM finding it offers only existing,
currently unbound or verified-missing targets in the same domain. Audiobook targets are existing parts
under existing representation, edition, work and author identities; the lookup cannot create or infer
any of them. A selected bind repeats root containment and physical identity checks, uses a target CAS,
updates inventory and ownership in one transaction, and writes a root-relative opaque audit event. An
audiobook bind also serializes through its existing representation and derives `part_count` and
`filled`/`incomplete` status from the attached present parts. Observe denies this mutation, and no bind
path moves, copies, renames, deletes or opens media bytes.

Studio exposes only aggregate counts for every filesystem-bearing Integrity finding. Exact paths
remain server-side durable evidence so the Workbench can revalidate opaque selection ids. Analysis
is `READ_ONLY_ANALYSIS`, including in Shadow Observe; it cannot create an attachment, inventory
record, plan, job, audit event or filesystem operation. A later reviewed plan is a separate action.

## Unpack reconciliation (M30 × W1.5)

`UnpackReconciliationService` joins the preserved original payload, the unpack operation, the archive's
DECLARED entries and the ACTUAL staging output. Anything present but never declared is `undeclared`
and **non-selectable in this reconciliation flow**: there is deliberately no "trust the extractor"
action, because the archive safety plan never accounted for that file. This does not prohibit a
separate, deliberate privileged manual-import operation if an otherwise valid file is independently
present inside a registered root; that operation creates and re-verifies its own immutable plan and is
not approval of the extractor output through reconciliation. Declared-but-absent entries are shown too.
Failures are classified `UNSAFE_ARCHIVE` (a safety-gate rejection) vs `ENVIRONMENT` (missing
extractor/space) so the operator knows whether to fix the box or drop the release.

## Safe Mode / Shadow Observe (M30.2)

Discovery, analysis, target mapping and plan creation stay available under Observe — `/workbench/scan`
and `/workbench/plans` are consciously classified in the deny-all allowlist (they make no external
call, no filesystem write, and persist only operational plan/audit state). `/workbench/plans/:id/execute`
is NOT exempt: it returns `EFFECT_DENIED` (503) at the effect boundary, and the reviewed plan survives
untouched for later execution. The UI shows an unmissable `PLAN ONLY — SHADOW OBSERVE ACTIVE` banner
and disables Execute.

## Tests (M30.2)

`plan-immutability.test.ts` (28) — durable evidence; execute-replays-exactly; source replaced
(same bytes, new inode); size changed; source vanished; target appeared; ownership changed;
representation changed; stale stays stale; executed not re-executable; safe mode plans but never
places; one conflict makes the batch stale (no half-execution); multi-episode mapping; hash covers
representation; root containment (outside/traversal/symlink-escape/read-only root); discovery
(no link following, forged cursor, pagination, cancellation, extension filter); strategy fidelity +
hardlink shares the inode. `reconciliation.test.ts` (9) — declared vs actual, undeclared non-selectable,
declared-missing, links never offered, unregistered staging root enumerates nothing, reject, failure
classification. Server E2E `workbench-e2e.test.ts` — roots surface, discover, arbitrary path REFUSED,
analyze outside root REFUSED, legacy direct route + handler absent, reviewed plan → execute by id →
executed → 409 on replay, read-only target REFUSED, stale source → verify → 409, Observe plans but
execute is 503, reconciliation end-to-end.
