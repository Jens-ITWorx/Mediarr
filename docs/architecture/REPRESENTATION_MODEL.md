# Representation Model — Multi-Version Media (architecture, 2026-08-25)

Owner requirement (mandatory architecture, not later polish): first-class multi-representation
media with a clean separation of **Edition** and **Representation**, representation-specific
quality profiles / root folders / acquisition routing, Seerr mapping to representation
profiles, and media-server-aware multi-version publishing.

This is the capability Radarr/Sonarr fake with **separate instances** (a whole second
Radarr-4K install with its own database). Mediarr models it natively in one system.

## The two axes

A monitored work has TWO independent axes of variation:

1. **Edition** — a distinct *content* variant. Theatrical vs Director's Cut vs Extended vs
   IMAX; album Standard vs Deluxe; a specific ISBN. Different editions are different content
   and are chosen by the user's intent. (Already modeled: `movie_editions`.)
2. **Representation** — a technical *rendition* of a given edition at a target quality tier.
   "2160p HDR", "1080p", "SD". Same content, different encode/resolution/source. This is the
   multi-version axis and is NEW.

They form a matrix. A Director's Cut may exist simultaneously as a 2160p representation and a
1080p representation. Most works have one edition (default) with one or more representations.

```
Movie (identity)
└─ Edition            "Director's Cut"        ← content variant (existing)
   ├─ Representation  slot=2160p              ← NEW: technical rendition
   │  └─ file_asset(s)                            own quality profile, root folder, routing
   └─ Representation  slot=1080p
      └─ file_asset(s)
```

For episodic content the representation attaches per episode (or per season pack context):
`Episode → Representation(slot) → file_asset`.

## Representation Profile

A **Representation Profile** names the set of representation SLOTS a monitored item should
maintain. It is what the user assigns to a movie/series (or a whole library).

```
RepresentationProfile {
  id, name, domain,
  slots: [
    {
      key: "2160p",                    // stable slot identity
      label: "4K UHD",
      qualityProfileId,                // representation-specific quality profile
      rootFolderId,                    // representation-specific root folder
      clientTag: "uhd",               // routing hint → download client selection + category
      required: true,                  // must be filled for the item to be "complete"
      minPriority?: number             // ordering when clients/indexers are shared
    },
    { key: "1080p", label: "HD", qualityProfileId, rootFolderId, clientTag: "hd", required: true }
  ]
}
```

Examples:
- **Single 1080p**: one slot. This is the default profile and reproduces today's behavior.
- **Dual 4K + 1080p**: two slots, each with its own profile + root + routing. Both are
  acquired, imported and published independently.

## Root folders as first-class

Root folders become a real table (`root_folders`: id, domain, path, label). Representation
slots reference `rootFolderId`. This lets 2160p land on `/data/media/movies-4k` and 1080p on
`/data/media/movies`, on different pools if desired. The M12 library roots become the seeded
defaults; the Storage Doctor probes each root.

## Acquisition routing per representation

`AcquisitionOrchestrator.acquire` becomes representation-aware:

1. Resolve the item's Representation Profile (item override → library default → system default).
2. For each UNFILLED or UPGRADABLE slot:
   a. search with the SLOT's quality profile (an unfilled 2160p slot searches for 2160p even
      when a 1080p already exists — they are independent);
   b. decide with the slot's policy;
   c. route the grab to a download client selected by `clientTag` (and stamp a
      representation-aware category — see below);
   d. import into the slot's root folder, with representation-aware naming.
3. The decision snapshot records `representationSlot` so G04 explains *which version* it was
   serving and why.

Slots are independent state machines: a 2160p slot can be `wanted` while the 1080p slot is
`filled`; Hunt campaigns and RSS both iterate slots, not just items.

## Domain- and representation-aware categories/tags

Download-client category/label is derived from a template over `{domain}` and
`{representation}` so seedboxes/clients organize by version and Mediarr can reconcile ownership:

```
categoryTemplate = "mediarr-{domain}-{representation}"
  → "mediarr-movies-2160p", "mediarr-tv-1080p", "mediarr-music-flac"
```

Configurable per client and per representation slot (`clientTag` overrides the `{representation}`
token). This also drives the seed-contract ownership check (Mediarr-owned jobs are identified
by category) and cross-seed hints. Non-video domains use format tokens (`flac`, `mp3-320`).

## Seerr mapping to representation profiles

Seerr already models normal vs 4K as separate services. Mediarr keeps ONE install and maps
each compat persona to a Representation Profile:

- `compat:radarr` (standard) → representation profile "1080p"
- `compat:radarr-4k` (a second virtual persona) → representation profile "2160p"

A Seerr 4K request lands on the same movie identity but activates the 2160p slot. The persona's
`rootfolder`/`qualityProfile` endpoints report the slot's root/profile. This extends the M13
gateway with per-persona representation binding; existing single-representation setups are
unaffected (they map to the default profile).

## Media-server-aware multi-version publishing

Plex ("Versions"), Jellyfin/Emby ("Alternate Versions") support multiple files for one movie.
When >1 representation is filled:

- naming uses representation-aware placement so the server groups them as versions of one item
  (Plex: same movie folder, resolution in the filename, e.g. `Movie (2019) - 2160p.mkv` /
  `Movie (2019) - 1080p.mkv`; Jellyfin: the documented multi-version folder/suffix convention);
- the post-import media-server refresh (M13) publishes all versions and the Integration Center
  shows which versions each server has vs Mediarr's inventory.

A new naming token `{Representation}` and a `representationPlacement` policy (filename-suffix vs
version-folder, per server) govern this.

## Schema (migration 0013, additive)

```
root_folders(id, domain, path, label, free_probe JSON?, created_at)
representation_profiles(id, name, domain, slots JSON, is_default, created_at, updated_at)
-- per-item assignment (nullable → falls back to library/system default)
movies.representation_profile_id, series.representation_profile_id   (added, nullable)
-- the representation slots' realized state, per movie edition / per episode
movie_representations(id, edition_id, slot_key, quality_profile_id, root_folder_id,
                      monitored, status, created_at, updated_at)
movie_representation_files(representation_id, file_asset_id)   -- PK(both)
episode_representations(id, episode_identity_id, slot_key, quality_profile_id,
                        root_folder_id, monitored, status, created_at, updated_at)
episode_representation_files(representation_id, file_asset_id)
```

`status ∈ {wanted, filled, upgradable, unmet}`. Existing `movie_edition_files` /
`episode_file_mappings` remain for backward compatibility; the backfill creates a "default"
representation per edition/episode that already has files and links them, so nothing regresses.
New acquisition writes through representations; legacy reads keep working during the transition.

## Rollout (sequenced — see POST_1_0_ROADMAP.md)

- **R1 (foundation, THIS slice)**: schema + Root Folder & Representation Profile repositories +
  CRUD API + default seeding + backfill + category/tag scheme helper. No behavior change unless
  a multi-slot profile is assigned.
- **R2**: representation-aware acquisition routing (per-slot search/decide/grab/import) + hunt
  and RSS slot iteration + representation in decision snapshots.
- **R3**: representation-aware naming + media-server multi-version publishing.
- **R4**: Seerr 4K persona binding to representation profiles.
- **R5**: representation UI (slots on Detail, profiles in the Studio, roots in Storage).

## Non-goals

- Not a generic "arbitrary variants" system: slots are a bounded, user-defined set (a handful),
  not an open matrix. This keeps decision/hunt cost bounded and the UI legible.
- Editions are NOT collapsed into representations; they stay orthogonal (content vs rendition).

## Music Extension Boundary - 2026-10-11

This is the next implementation boundary, not a claim that Music slots are delivered. The
existing Music path selects one canonical album edition, binds durable transfers to its exact
tracks and imports through the common journal. Its occupied-track/no-upgrade checks currently
span all mapped files. Reusing that path unchanged for a second representation would either
ignore the requested slot or refuse every already-mapped track.

Music must retain the two axes: an edition owns content/disc/track identity; its technical slots
own independent desired quality, root, routing and mapped-file state. Keep the shared
Representation Profile, root, policy scope, Job Engine, ownership and import journal machinery.
Do not feed Music into the existing video-only QualityName ladder. Music quality must be a typed
audio projection of the shared policy vocabulary and be consumed by both peer ranking and actual
post-download probing. Filename/extension evidence is a search claim, not codec authority.
The actual-codec admission repair preceding this extension checks every audio stream; hybrid or
unknown modes need positive evidence. Historical receipts are not retroactively reclassified.

The shared audio contract now separates supported extension claims from explicit observed codec
classes, and actual admission refuses unknown streams even with a lossy minimum. Recorded track
Files evidence exposes the class without claiming fresh physical presence; stale, missing or failed
reads remain unknown. These are prerequisites, not representation activation or asset backfill.
The existing `minFormatTier: lossy` is deliberately a lower bound and still admits lossless audio.
It cannot by itself distinguish two technical rendition goals. A new slot needs an explicit typed
audio target, consumed by both candidate selection and all-stream probe admission, in addition to
the current policy/provenance snapshot. Never reinterpret old minimum-tier receipts as exact targets.

The optional explicit target is now consumed on the existing Music quality-policy path. A strict
version1 tier/optional observed-codec goal is inherited and edited through the current governed
Artist/Album policy surfaces. Unambiguous suffix claims can qualify search candidates; ambiguous
containers remain unknown. Actual probing checks every stream against the goal. Absent-target
serialization and revision hashes remain identical to the old resolver; target changes invalidate
pending admission. This delivers exact quality admission, not independent slots or replacement
authority. Existing occupied-track guards, immutable transfers and receipt-first recovery stay.

Ownership preparation is now additive migration0095: no columns are added to legacy edition rows
used by receipt hashes. Prepared slot rows have composite slot/edition and track/edition references,
explicit shared root/profile references and retained file ownership. Prepared state cannot certify
fulfillment. Legacy file/edition, rename, rebind, copy/retirement and physical deletion/import writers
hold such references until their representation-aware consumers exist. PostgreSQL edition writers
also fence FK insertion, and populated migration rollback refuses under a table fence. Invalid
registered Music identity/path evidence holds global physical operations. No API activation or
legacy asset classification follows; native concurrency remains a separate proof.

Prepared-configuration diagnostics now consume explicit optional `audioTarget` goals on shared
Music profiles. Video profiles reject those goals. An authenticated read-only snapshot validates
bounded unique routing, selected edition/tracks, exact slot/profile goal and root, full inherited
quality evidence and configuration revision. A broad inherited tier permits a more specific codec;
an inherited codec or lossless minimum cannot be weakened. Root paths stay private; labels and opaque
revisions are public. The snapshot uses repeatable read on PostgreSQL and one SQLite WAL snapshot;
an inconsistent caller transaction refuses. `canActivate` and `canAcquire` are literal false.
This is configuration readiness, not a persisted transfer binding, physical presence or fresh import
authority. Completed historical receipts cannot acquire this new authority retroactively.

The reached acquisition/import boundary now retains full edition disc context after occupied-track
filtering, and explicit filename disc constraints survive a flattened local batch through bounded
saved remote association. These remain matching claims, not physical tag/codec authority. Ambiguous
association stops before fresh journal work; completed receipts recover first and keep their old
payloads/hashes even if today's file manifest is unusable. A Music slot must carry this same full
edition and immutable transfer evidence; adding a slot cannot erase disc ambiguity or reinterpret
an old receipt as permission for a different rendition/root. Bounded same-peer/same-parent CD
folders now produce an additional complete-edition search claim when observed disc numbers exactly
match full edition context. Original folder claims/filenames remain immutable. Extra disc/audio
folders, flat audio, unsafe evidence and basename collisions refuse aggregation. Existing quality,
physical admission, immutable binding and journal/recovery remain authoritative; no slot or permission
to combine unrelated peers, editions or roots is inferred.

Keep new slot references in the same ownership/removal boundary as canonical track mappings and
retained-original assignments. Existing detach/reattach, rename, copy/retirement and recovery paths
must either consume immutable slot references or refuse that scope until they do; recording only
a new slot row while those writers ignore it does not deliver a safe independent representation.

Acceptance before an activatable setup or acquisition command:

- Assign bounded slots to an exact edition under current-admin, Observe, policy/config writer,
  edition writer, revision and atomic audit checks. A changed selected edition, profile, root or
  policy invalidates admission rather than silently rebinding a queued operation.
- Bind each transfer, candidate decision, journal intent and recovery path to one immutable slot
  and its root/policy/routing evidence. Preserve genuine v1 transfer/receipt hashes: adding new
  edition columns to today's selectAll-based hash must not strand historical imports.
- Derive wanted tracks within that slot. A file in a different representation is neither fulfillment
  of this slot nor permission to replace it. Keep the canonical track mappings and retained Music
  ownership anchors; all new representation references must participate in ownership/removal guards.
- Refuse unclassified existing assets rather than backfilling codec/slot identity from extensions.
  Slot configuration alone never authorizes a physical move, overwrite, upgrade or deletion.
- Prove two same-edition renditions can search, import and recover independently in disposable
  roots, with exact original bytes/mappings retained. Also prove stale configuration, duplicate
  positions, wrong edition/codec, shared ownership, interrupted jobs and audit refusal fail closed.
- Expose the real slot state, effective policy/provenance, root label, review conflicts and job
  feedback on Music detail and the existing profile surfaces. Mapped counts must not claim current
  physical availability. Verify desktop/mobile, keyboard, failures and recovery before closure.

Do not expose an activatable Music setup while its acquisition/import/recovery consumers still
use the legacy album-only binding. Native Linux/PG, actual slskd and media-server acceptance remain
distinct delivery gates; a configuration/schema-only checkpoint is still PARTIAL.
