# Torrent Data Ownership Graph — Architecture (M29)

A canonical **physical** ownership model that answers **"who still needs these bytes?"** before any
byte is touched. Engine: `@mediarr/storage/ownership.ts` (`OwnershipGraph`). Migration:
`0025_ownership_graph`. This is a data-safety milestone, not a dashboard.

## Physical identity (never name+size)

A physical file is keyed on filesystem identity `(device_id, inode)` from `statIdentity`
(`{sizeBytes, deviceId, inode, linkCount, mtime}`). Two paths are the SAME file iff device+inode match.
`sample_hash` is stored only when disambiguation truly needs it — Mediarr never hashes terabytes by
default.

## Model (migration 0025)

- `physical_files` — the canonical node (`unique(device_id, inode)`, size, link_count, seen timestamps).
- `ownership_claims` — an edge from a physical file to an owner (`owner_kind` ∈ torrent / library /
  import-source / recycle / tombstone; `owner_ref`; `path`; `active`). Multiple active claims on one
  physical file ⇒ shared bytes (cross-seed / library-hardlink).
- `owned_torrents` — reconciled client state: client/hash/name/save-path/category/tags/state/progress/
  tracker/ratio/seed-time/**seed-contract**/**mediarr-ref**/missing.
- `torrent_content` — a torrent's files, linked to physical files once observed.

## Reconciliation & classification

`ingestTorrent(TorrentInfo)` stats each content file → upserts the physical file → records a `torrent`
claim (missing files flag the torrent). `ingestLibraryFile(fileAssetId, path)` records a `library`
claim. `classify(physicalFileId)`:

- `cross-seeded` — ≥2 torrent claims;
- `owned-by-library` — library + ≥1 torrent;
- `library-only` / `torrent-only`;
- `orphan-data` — no active claim;
- plus `missing-data` (torrent content absent), `broken-hardlink`, `unregistered-torrent`
  (torrent with no `mediarr_ref`), `ownership-ambiguous`.

## Hardlink truth & waste

`hardlinkTruth(a, b)` compares device+inode (proven with a real `linkSync`: shared inode ⇒ same; same
bytes different inode ⇒ not same). `detectBrokenHardlinks()` finds a library file and a torrent file
with the same basename+size but DIFFERENT inode — a copy where a hardlink was intended — and quantifies
the wasted bytes. These findings surface through the existing `library.integrity` report
(`brokenHardlinks`, `ownershipWasteBytes`), not a disconnected UI.

## Orphans

`detectOrphans(roots)` walks the roots and flags files no active owner claims. No auto-cleanup — M29
produces evidence and plans only.

## Ownership-aware deletion planner (fails closed)

`planDeletion({ownerKind, ownerRef})` — for every physical file the requested owner references:

1. **Re-verify** the claimed path still resolves to its recorded inode. If it is gone or now a different
   inode (moved / hardlink-replaced-by-copy / deleted externally) → `blocked-ambiguous`, `safe:false`.
   **Fail closed** — never guess.
2. If another active owner remains → `remove-registration-only` (preserve the data).
3. If no other owner remains → `data-removable-after-contracts` (removable, but gated downstream by
   Seed Contract + retention).

The planner **never deletes**. Execution is downstream through the File Operation Journal / Recycle Bin
/ Deletion Tombstones / Seed Contracts / Change Planner. Acceptance proves: removing one of two
cross-seeds, the final torrent while the library remains, or the library while seeding remains all
preserve bytes; a no-owner case yields a safe removable plan; broken hardlink / duplicate-copy waste /
orphan are detected; and a client outage never yields an unsafe decision.

## Wiring

Runtime exposes `runtime.ownership`; the `ownership.reconcile` job ingests torrents (from a payload /
qBittorrent-class source); `library.integrity` reconciles library files + attaches ownership findings.
Routes: `POST /ownership/reconcile`, `POST /ownership/plan-deletion`, `POST /ownership/findings`,
`GET /ownership/physical/:id`.

## Tests & gates

18 tests (acceptance + failure injection on SQLite + PostgreSQL; real-fs hardlink truth + orphan
detection) + a server E2E with real hardlinked files. Migration 0025 on SQLite + PostgreSQL 17.

## Gates / residuals

- `QBITTORRENT_LIVE_OWNERSHIP: BLOCKED — no client configured` (reconcile job + E2E cover the contract;
  a qBittorrent `/torrents/files` fetch is the remaining live wiring). Not a functional pass.
- `OWNERSHIP_UI_BROWSER_REVIEW: BLOCKED — extension not connected` (findings surface via Library
  Integrity + API; the panel folds into Storage Topology / M30).
- Deletion is planned, not executed (owner constraint for M29); execution lands with the Lifecycle
  Engine / M30 repair flows.
