# packages

Workspace packages shared by `apps/server` and `apps/web`. Boundaries follow domain and adapter
ownership; each package has its own tests next to the source.

## Core platform

| Package      | Responsibility                                                          |
| ------------ | ----------------------------------------------------------------------- |
| `config`     | Runtime configuration, environment parsing and defaults                 |
| `contracts`  | Shared API request/response contracts between server and web            |
| `database`   | SQLite/PostgreSQL access, schema migrations and test helpers            |
| `domain`     | Core media entities, identity and capability model                      |
| `effects`    | Effect broker and capability gates for every side effect                |
| `jobs`       | Durable job engine, events, resource governance and leases              |
| `networking` | SSRF-aware HTTP client and outbound-request policy                      |
| `storage`    | Roots, file operation journal, imports, recycle bin and ownership graph |
| `workbench`  | Manual import and repair workbench                                      |
| `monitoring` | Monitorable sources, wanted state and scheduled hunting                 |
| `extensions` | Extension SDK and sandboxed plugin host                                 |

## Acquisition and policy

| Package            | Responsibility                                                 |
| ------------------ | -------------------------------------------------------------- |
| `acquisition`      | Search, decision and grab pipeline shared by all media domains |
| `indexers`         | Indexer protocols, definitions, deduplication and health       |
| `download-clients` | Torrent, Usenet and blackhole download client adapters         |
| `soulseek`         | Soulseek acquisition through slskd                             |
| `release-engine`   | Release parsing, qualities, custom formats and restrictions    |
| `naming`           | Naming templates and filesystem-safe rendering                 |
| `metadata`         | Metadata providers, fallback, provenance and credentials       |
| `subtitles`        | Subtitle providers, scoring and synchronization                |

## Media domains

| Package       | Responsibility                      |
| ------------- | ----------------------------------- |
| `books`       | Books and editions                  |
| `audiobooks`  | Audiobooks                          |
| `comics`      | Comics and issues                   |
| `periodicals` | Magazines and other periodicals     |
| `podcasts`    | Podcast feeds and episodes          |
| `creator`     | Creator / web video channels        |
| `adult`       | Opt-in, privacy-scoped adult domain |

## Integrations and migration

| Package           | Responsibility                                                           |
| ----------------- | ------------------------------------------------------------------------ |
| `integrations`    | Media servers, Seerr, Audiobookshelf, Home Assistant, Last.fm and others |
| `notifications`   | Notification channels and delivery                                       |
| `migration`       | Import from existing Sonarr/Radarr/Lidarr/Prowlarr/Bazarr/Readarr/Mylar  |
| `donor-migration` | Reader for legacy AoNarr databases                                       |
