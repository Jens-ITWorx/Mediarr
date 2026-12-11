# Soulseek / slskd Acquisition (M22)

Soulseek proves Mediarr's acquisition model is not tied to the traditional \*Arr protocols. A
Soulseek result is a **peer + folder + file listing**, not a Torznab/Newznab release — and a peer
folder is **mutable**. `@mediarr/soulseek` models that reality and **composes** the shared
principles (identity → completeness → quality → peer reliability) without leaking Soulseek
special-cases into the core Release/Indexer architecture (ADR 0007 kept identity matching
domain-agnostic; the same pattern applies here).

## Ownership boundary

**slskd** (a separate external service/container) owns the Soulseek protocol, network and transfer
engine. **Mediarr** owns orchestration, identity, scoring, policy, acquisition history and import.
`SlskdClient` only speaks HTTP to slskd; it never embeds slskd, copies slskd code, requires Lidarr,
or fakes a Lidarr-plugin.

## Configuration + credentials

slskd is a normal Mediarr **integration** (kind `slskd`): base URL, API key, timeout, search limit.
The API key comes from Mediarr's **secure runtime credential model** (resolved lazily), sent as
`X-API-Key`, and never logged / never in the Support Bundle / never read back in plaintext /
never in the Decision Inspector (SafeHttpClient redacts it). No container rebuild to configure.
**Capabilities are discovered**, not assumed — an absent slskd feature is reported, not faked.

## Not an indexer — the candidate model

`PeerCandidate` = one peer's folder that answered a search: `username`, `online`, `hasFreeUploadSlot`,
`uploadSpeed`, `queueLength`, `folder`, `files[]` (filename/size/extension/advertised bitrate/length),
`totalSizeBytes`, `audioFileCount`, `observedAt`. The peer's advertised bitrate/length is **evidence
only** — never trusted metadata (see Media Truth below).

## Immutable candidate snapshots

Because a peer folder mutates, every evaluation/grab persists an **immutable** `CandidateSnapshot`
(migration 0019 `soulseek_candidate_snapshots`): peer state, file listing, completeness, match
evidence, peer score, decision, timestamp. The historical Decision Inspector reads snapshots — a
later peer mutation never rewrites history (proven in `acquisition.test.ts`).

## Correctness-first ranking (same principles, source-specific)

`rankSoulseekCandidates` applies a **strict** order:

```
media identity / completeness  >  quality policy  >  peer reliability  >  speed convenience
```

A **fast WRONG album loses to a slower CORRECT album**; peer reliability (`scorePeer`: free slot,
speed, queue depth, success/failure history, preferred/ignored peers) only **breaks ties** among
media-correct, policy-satisfying candidates — it can never override media correctness. Album
completeness matches wanted tracks against the folder; the **missing-track fallback** is
first-class (a single wanted track can be satisfied without re-acquiring the whole album).

## Search escalation

`SoulseekAcquisition.searchAndDecide` runs an escalation ladder (`albumEscalation`: exact
artist+album → album only → artist/album aliases), stopping at the first strategy that yields an
accepted winner. Policy Studio may supply a better configured strategy.

## Transfer lifecycle + failure

`SlskdDownloadExecutor` enqueues the winner's **audio** files via slskd and polls transfers
(queued / in-progress / completed / errored). A peer that **disappears** between decision and
transfer is a **normal acquisition failure** (`peer-offline`) recorded against peer-reliability
history — never a crash, never an endless retry of the same peer. The next candidate goes through
normal scoring/policy.

## Outage semantics

`SlskdClient` maps failures to `SlskdError` kinds (`unreachable` / `unauthorized` / `not-configured`
/ `protocol`); `capabilities()` returns `reachable:false` rather than throwing. Acquisition returns
a clean **degraded** result — only the Soulseek capability degrades; the rest of Mediarr stays
healthy. Music identity is **evidence-only** (provider-degraded — works from the local model).

## Composition points (shared machinery)

- **Identity**: the MusicBrainz identity foundation (M24) — Mediarr identity is permanent; Soulseek
  metadata is evidence.
- **Path mapping**: the Storage Topology / RemotePathMapper (slskd's `/downloads/...` → Mediarr's
  `/data/downloads/...`) — no slskd-specific path hacks.
- **Media Truth**: before final music import, the Media Truth Engine verifies the ACTUAL files
  (codec/bitrate/sample-rate/bit-depth/duration/readability) — a file *named* FLAC is not trusted
  FLAC metadata; actual files are truth.
- **Import**: the journaled Import Engine (File Operation Journal) with music naming — no
  Soulseek-specific direct moves; unrelated album files are never touched; the missing-track fill
  preserves the rest of the album.

## End-to-end (done)

The complete replacement flow is wired and tested (33 tests across matching / acquisition /
executor / **import** / **transfer** + the unified-inspector contract):

- **Transfer → Media Truth → journaled import** (`SoulseekMusicImport` + `SoulseekTransferManager`,
  migration 0020): start → poll → completion → completed-path map → `analyzeFile` truth check →
  track/album verification (number/title + duration confidence) → `planImport`/`ImportExecutor` +
  `MusicRepository.mapFileToTracks` → fulfillment. Acceptance: complete album, missing-track without
  touching existing, multi-disc, quality-differs-from-filename, corrupt audio, completed-path
  mismatch, duplicate/upgrade, restart-idempotent, durable restart-resume, peer-offline → failed.
- **Unified Release Explorer / Decision Inspector**: `GET /decisions` returns Soulseek candidates
  **source-tagged** with peer/queue/speed/completeness (never flattened to torrent terminology);
  the DetailPage renders them in a "Peer sources (Soulseek)" section reusing shared components.
  Historical snapshots remain immutable.

## Tracked residual (honest scope)

- **Live slskd validation** — `SLSKD_LIVE: BLOCKED — connection configuration unavailable` (no
  slskd env/integration config or reachable instance in this environment). Mock/fixture coverage
  stands in; the live gate (health/auth, real search, real candidate parsing, capability discovery,
  optional controlled transfer) runs when a slskd instance + credentials are configured. See
  the pull request history for the review and fixes.
