# Mediarr

Mediarr is a self-hosted media automation platform. It manages movies, series, music, books,
audiobooks, comics, podcasts and creator media from one web interface, and brings monitoring,
search, acquisition, import, naming, quality policy, subtitles, calendar and health together
without taking control away from the operator.

> **Status: pre-1.0.** Start with an empty evaluation instance. Enable **Observe** before connecting any download client or mounting an existing media library.

[Run locally with Docker](#quick-start) · [Start in Observe](#first-session-in-observe) · [Security policy](SECURITY.md)

![Mediarr command center on an empty test instance with the Observe status banner visible](docs/screenshots/observe-overview.webp)

The screenshot shows a disposable instance with no media library or download client attached.

- [Features](#features)
- [Quick start](#quick-start)
- [Safety model](#safety-model)
- [Repository layout](#repository-layout)
- [Development](#development)
- [Documentation](#documentation)
- [Contributing and security](#contributing-and-security)
- [License](#license)

## Features

- **One app for many media types** — movies, series, music, books, audiobooks, comics, podcasts,
  periodicals and creator/web media, each with domain-aware matching and naming.
- **Search and monitoring** — interactive search, automatic wanted/upgrade hunting, RSS and feed
  catch-up, calendar and iCal feeds.
- **Indexers and download clients** — Torznab/Newznab-style indexers, common torrent and Usenet
  clients, and Soulseek via slskd.
- **Release intelligence** — release parsing, quality profiles, custom formats, language and
  release restrictions, blocklists.
- **Safe imports** — planned and journaled hardlink, reflink, copy and move operations with a
  manual import and repair workbench.
- **Library health** — Media Truth, integrity and duplicate review, missing/mismatched items and a
  health coach that explains what needs attention.
- **Subtitles and metadata** — subtitle search and sync, multi-provider metadata with field-level
  provenance and manual locks.
- **Integrations** — Seerr-compatible API personas, media servers, Tdarr, notifications, scoped
  API tokens and webhooks.
- **Migration** — opt-in import from existing Sonarr, Radarr, Lidarr, Prowlarr, Bazarr, Readarr
  and Mylar setups.
- **Operations** — Observe / Shadow / Active runtime modes, backups with restore tests,
  diagnostics and a durable job engine.
- **Accounts** — local accounts with TOTP and passkeys, optional OIDC sign-in.

Mediarr does not replace your download clients, media server, Seerr or Tdarr. It integrates with
those tools and owns the automation and library-management layer.

## Quick start

Requirements: Docker with Compose, and a persistent directory for configuration.

```bash
git clone https://github.com/Jens-ITWorx/Mediarr.git
cd Mediarr
cp .env.example .env
# Set MEDIARR_BOOTSTRAP_TOKEN in .env to a unique random value of at least 32 characters.
# For example, generate one with openssl rand -hex 32.
docker compose -f compose.example.yml up --build -d
```

Open <http://127.0.0.1:9494>, enter the bootstrap token once, and create the first administrator.
Clear `MEDIARR_BOOTSTRAP_TOKEN` in `.env` after setup succeeds and run
`docker compose -f compose.example.yml up -d` again to apply the change.

### First session in Observe

1. After creating the administrator, open the operation-mode controls and turn on **Observe** before linking media roots or integrations.
2. Check for the **Observe** banner. Mediarr blocks acquisition and media changes in this mode.
3. Review the held-back actions and available previews. Enable a writing mode only for media and folders you have backed up and explicitly configured.

The example binds to loopback only. For LAN or remote access:

1. put Mediarr behind an HTTPS reverse proxy;
2. set `MEDIARR_SECURE_COOKIES=1` and list the proxy addresses in `MEDIARR_TRUSTED_PROXIES`;
3. keep the database and `/config` private;
4. register media and download roots inside Mediarr before enabling writes — mounting a directory
   does not by itself authorize Mediarr to change it.

More detail: [Docker](docs/deployment/DOCKER.md) ·
[Backup and restore](docs/deployment/BOOTSTRAP_RESTORE.md) ·
[Importing from *arr backups](docs/deployment/ARR_BACKUP_IMPORT.md) ·
[Passkeys](docs/deployment/PASSKEYS.md).

## Safety model

Mediarr is deliberately conservative with your files and network:

- new installations start without any filesystem authority;
- file mutations require an explicit runtime mode, a capability grant and a journaled plan;
- paths are confined to registered roots, and symlink escapes are rejected;
- deletion requires byte-level proof and current ownership evidence — "looks the same" is never
  enough;
- downloads and archives have destination, time and size limits;
- outbound requests go through an SSRF-aware HTTP client with an explicit private-host allowlist;
- credentials are encrypted at rest when a master key is configured;
- API tokens are scoped, stored as hashes, revocable and time-limited.

## Repository layout

| Path                    | Contents                                                                                                   |
| ----------------------- | ---------------------------------------------------------------------------------------------------------- |
| `apps/web`              | React + Vite user interface                                                                                |
| `apps/server`           | Fastify API, job runtime and static web hosting                                                            |
| `packages/`             | Domain, acquisition, storage, networking and policy modules — see [packages/README.md](packages/README.md) |
| `fixtures/`             | Recorded reference behavior used by regression tests                                                       |
| `scripts/`              | CI gate runner, browser acceptances, release and SBOM tooling                                              |
| `docker/`, `Dockerfile` | Container build and bundled-tool licensing                                                                 |
| `unraid/`               | Unraid Community Applications template                                                                     |
| `docs/`                 | Deployment, architecture, ADR and release documentation                                                    |

SQLite is the default single-instance database; PostgreSQL is supported for larger or externally
managed deployments. The production container serves the UI and API on port 9494.

## Development

Requirements: Node.js 24+, pnpm 10, and Docker for container builds.

```bash
pnpm install --frozen-lockfile

# API server (terminal 1)
MEDIARR_ENV=development MEDIARR_HOST=127.0.0.1 pnpm --filter @mediarr/server dev

# Web UI with hot reload (terminal 2)
pnpm --filter @mediarr/web dev
```

In PowerShell, set `$env:MEDIARR_ENV='development'` and `$env:MEDIARR_HOST='127.0.0.1'` before
starting the server. Development uses disposable local data.

Checks:

```bash
pnpm lint
pnpm typecheck
pnpm test          # set TEST_POSTGRES_URL to also run the PostgreSQL lane
pnpm build
bash scripts/ci.sh # the full CI gate set, identical to what CI runs
```

## Documentation

- [Documentation index](docs/README.md)
- [Architecture overview](docs/architecture/TARGET_ARCHITECTURE.md) and
  [architecture index](docs/architecture/README.md)
- [Architecture decision records](docs/adr/README.md)
- [Release checklist](docs/release/CHECKLIST.md)

## Contributing and security

Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). Please report vulnerabilities
privately as described in [SECURITY.md](SECURITY.md), not in a public issue.

## License

Mediarr is licensed under the GNU Affero General Public License v3.0 only (`AGPL-3.0-only`).
See [LICENSE](LICENSE), [NOTICE](NOTICE) and [LICENSE_POLICY.md](LICENSE_POLICY.md).
