# Storage, Import and Download Architecture

This is release-critical. Treat filesystem correctness as more important than UI velocity.

## Deterministic acquisition identity

Canonical chain:

```text
SearchIntent
→ SearchResult/ReleaseCandidate
→ ReleaseDecisionSnapshot
→ Grab
→ DownloadClientAdapter
→ ExternalClientJobId (hash/NZO/etc.)
→ Client-reported output path/files
→ Post-processing
→ ImportPlan
→ FileOperationJournal
→ File inventory reconciliation
```

Fuzzy title matching is a recovery fallback only.

## Import plan

Before writing files, produce a serializable plan containing:
- source files/assets;
- source device/filesystem;
- target entity and target paths from Naming Engine;
- selected strategy;
- expected hardlink/reflink semantics;
- collisions;
- free-space estimate + reservation;
- permissions/ownership policy;
- post-processing stages;
- cleanup behavior;
- seeding contract/consequences.

The same plan powers dry-run UI and execution.

## Durable File Operation Journal

Execution is a stateful journal with per-step precondition/postcondition verification and idempotency. On restart, inspect real filesystem state before resuming.

For cross-device move use copy → verify → atomic-place when possible → verify → unlink only after policy allows. A partially written target is never treated as completed import.

## Import strategies

Preference is configurable, with torrent-safe default:
1. hardlink when same filesystem and supported;
2. reflink/clone when supported and policy allows;
3. copy;
4. move only when source retention is unnecessary.

Do not silently degrade from hardlink to copy if that would unexpectedly double large storage; report policy/space impact.

## Storage Topology Doctor

Inspect and test:
- configured container paths;
- download-client reported paths;
- Mediarr-visible paths;
- remote path mapping;
- `stat` device IDs;
- read/write/execute permissions;
- hardlink capability using a temporary test file;
- reflink capability where applicable;
- atomic rename behavior;
- free space/reserved thresholds;
- case sensitivity/case-fold collisions/path normalization;
- symlink traversal boundaries;
- UID/GID/UMASK/chmod/chown expectations;
- common NFS/SMB mount behavior/options and actionable warnings;
- Unraid XFS/Btrfs/ZFS/cache→array mover reconciliation considerations.

Produce plain-language fixes for common Unraid mount errors.

## Completed Download Handling

Client adapters must expose capabilities and completed path/file metadata. Handle:
- torrent still seeding;
- paused/queued/completed states;
- SAB/NZB unpacked output;
- multi-file jobs;
- season/album packs;
- user-changed categories/paths;
- remote clients via mappings;
- source files intentionally retained for seed contract.

## Torrent seed contract

Persist effective ratio/time/pack-time requirements from tracker/indexer metadata plus user policy. Never remove source data while required seeding is outstanding. Explain remaining obligation in UI.

## Failed Download Handling

State machine distinguishes:
- transport failure;
- client job missing;
- stalled/no progress;
- import failure;
- validation failure;
- corrupt media;
- wrong release/entity;
- disk/permission failure;
- uncertain file-operation state.

Retry/research/blocklist behavior is reason-specific. Avoid endless loops.

## Queue Recovery / helper-tool lessons

Internalize useful queue-cleaner concepts:
- stall thresholds;
- strikes before destructive cleanup;
- different private/public tracker safety;
- blocklist bad release and search replacement;
- detect imports repeatedly failing;
- detect unregistered jobs where supported;
- keep audit evidence.

## Archive handling

AoNarr's extraction becomes an explicit post-processing job stage. Guard archive bombs, traversal, available space and cleanup. Preserve original until successful verified import according to policy.

## Extra files and sidecars

Use typed companion assets from `NAMING_MEDIA_TRUTH.md`; import subtitles/NFO/artwork/cue/chapters/playlists/extras according to explicit policy. Unknown files do not vanish silently.

## File inventory

Track path, device, inode/file identity where meaningful, link count where useful, size, timestamps, linked domain entity, acquisition source, technical media info and optional hashes/fingerprints. Reconcile incrementally and periodically; filesystem watchers are hints, not the sole source of truth.
