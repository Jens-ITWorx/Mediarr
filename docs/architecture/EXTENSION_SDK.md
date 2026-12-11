# Extension SDK boundary

Mediarr's extension SDK is a **typed, versioned contract boundary**, not an arbitrary-code plugin
loader. Built-in adapters are statically linked, reviewed and registered with
`@mediarr/extensions`. The host accepts no path, URL, module specifier, shell command or `eval`
hook from an extension manifest. This is intentional: an integration must never crash or take over
the core process merely by being configured.

## Contract

Every extension declares a semantic version, API version, one or more of the thirteen product
extension kinds, capabilities, a bounded structural JSON config schema, permissions and optional
**secret names**. Secret values are host-owned and resolved only at the call boundary; they are not
configuration, status or health data.

The registry validates manifests before registration, rejects API mismatch, duplicate identity,
unknown permissions, malformed secret names and unsupported schema shapes. Config validation is
structural and deliberately supports no remote `$ref` or executable validator.

At runtime, the existing download, metadata, monitoring, indexer, Soulseek, subtitle, media-server,
notification, list, extractor and post-processing seams register through this catalog. The
authenticated `GET /api/v1/extensions` endpoint exposes installed code, contract kinds,
capabilities, declared authority and registration status. It never returns a secret value or an
executable module locator.

## Typed seams

Each runtime seam is a TypeScript contract that built-ins implement and core logic depends on:

| Seam | Contract | Built-in implementations |
| --- | --- | --- |
| Notifications | `NotificationProvider` (`@mediarr/integrations`, `notify.ts`) — kind, required/secret settings, `send` | webhook, Discord, Slack, Telegram, Pushover, Gotify, ntfy, SMTP |
| Media servers | `MediaServerPublisher` (`@mediarr/integrations`, `types.ts`) — `test`, `libraries`, targeted `publishPath` | Plex/Jellyfin/Emby (`MediaServerClient`), Audiobookshelf |
| Indexed releases | `IndexedReleaseSource` (`@mediarr/indexers`, `planner.ts`) — federated search + per-indexer client | `SearchPlanner` (Torznab/Newznab/definitions) |
| Peer search | `PeerSearchSource` (`@mediarr/soulseek`, `types.ts`) — folder-grouped peer candidates | slskd (`SlskdClient`) |
| Media extraction | `ExtractorProvider` (`@mediarr/creator`) — list, probe, download | yt-dlp, direct media-file URLs (`DirectMediaExtractor`) |
| Lyrics | `LyricsProvider` (`apps/server/src/services/lyrics.ts`) | `.lrc`/`.txt` sidecar, embedded tag |

## Containment

Health checks run with an abort signal and a bounded timeout. A throw, rejection or timeout becomes
that extension's `unavailable`/`degraded` status and failure count; it never throws through the core
runtime or prevents an independent extension's health check. Permission grants are checked against
the reviewed manifest and can only be narrowed.

## Future external distribution

External manifests can be catalogued, but external executable modules are not loaded until a
separate sandbox, lifecycle and signing decision exists. Declarative indexer definitions remain the
preferred extensibility path where they can safely express an integration.
