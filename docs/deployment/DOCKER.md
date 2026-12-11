# Deploying Mediarr with Docker

> Mediarr is free software under **AGPL-3.0-only**. Use the source and container locations
> published by the owner of your distribution; private development infrastructure is not a
> corresponding-source location.

## Quick start

```yaml
services:
  mediarr:
    build: .
    ports:
      - "127.0.0.1:9494:9494"
    environment:
      PUID: "1000"
      PGID: "1000"
      UMASK: "022"
      TZ: "Europe/Amsterdam"
      # Set a unique token for first setup; remove it after the admin exists.
      MEDIARR_BOOTSTRAP_TOKEN: ${MEDIARR_BOOTSTRAP_TOKEN:-}
      # Safe here only because the published host port is loopback-only.
      MEDIARR_ALLOW_INSECURE_HTTP: "1"
      # LAN services Mediarr may call (SSRF protection blocks private targets by default):
      MEDIARR_ALLOW_PRIVATE_HOSTS: "qbittorrent,jellyfin,tdarr,192.168.1.50"
      MEDIARR_MOVIE_ROOT: "/data/media/movies"
      MEDIARR_SERIES_ROOT: "/data/media/tv"
    volumes:
      - ./config:/config
      - /data:/data
    restart: unless-stopped
```

## The `/data` layout (why one mount matters)

```
/data
├── torrents/     ← download clients save here
├── usenet/
└── media/
    ├── movies/   ← Mediarr library roots
    └── tv/
```

Configure the exact Movie and Series paths through `MEDIARR_MOVIE_ROOT` and
`MEDIARR_SERIES_ROOT`; a mount alone does not grant filesystem authority. Downloads and media
sharing ONE Docker mount means one filesystem identity inside the
container, which is what makes **instant hardlink imports** possible (no copy, no double
space, seeding keeps working). With split mounts Mediarr still works — imports fall back to
copy-verify-place and the **Storage Doctor** screen shows exactly why, per directory pair.

### Recycle bin location

Deleted or replaced media is not copied into `/config`. Each library root keeps its own recycle bin
as a hidden `.mediarr-recycle/` folder inside that root, so recycling is an atomic same-filesystem
rename. Mediarr creates it on first use (with `.plexignore`/`.ignore` markers) and its own scans
skip it. If a media server indexes hidden folders, exclude `.mediarr-recycle` there.

Automatic permanent purge is **on by default after 30 days** (_Storage → Recycle bin purge_,
setting `recycle.autoPurge`; it can be turned off or given another age). The daily
`recycle.purge` job deletes items older than the chosen number of days (and past their recorded
14-day retention) only while the file's recorded identity still matches; mismatches raise one
Attention incident and are kept. While a library root is unavailable its items are skipped, never
marked purged. Observe/deny-all and Safe mode never purge. Older items in `/config/recycle` keep restoring and purging as before.

## Environment reference

| Variable                      | Default               | Meaning                                                                                                |
| ----------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------ |
| `PUID` / `PGID`               | 1000 / 1000           | ids for file operations; `/config` is chowned on start                                                 |
| `UMASK`                       | 022                   | file-creation mask for imports                                                                         |
| `TZ`                          | UTC                   | calendar/schedule timezone                                                                             |
| `MEDIARR_PORT`                | 9494                  | HTTP port                                                                                              |
| `MEDIARR_BOOTSTRAP_TOKEN`     | (empty)               | unique 32+ character proof required for production first setup, including loopback; remove after setup |
| `MEDIARR_ALLOW_PRIVATE_HOSTS` | (empty)               | comma-separated LAN hosts Mediarr may call out to                                                      |
| `MEDIARR_SECURE_COOKIES`      | 0                     | set `1` behind HTTPS — on plain HTTP it breaks login                                                   |
| `MEDIARR_ALLOW_INSECURE_HTTP` | 0                     | explicit LAN/loopback-only acknowledgement when Secure cookies are disabled                            |
| `MEDIARR_SECRET_KEY`          | auto-generated        | session signing key (persisted in `/config/secret.key`)                                                |
| `MEDIARR_SECRET_KEY_PREVIOUS` | (empty)               | set during key rotation so old sessions stay valid                                                     |
| `MEDIARR_DB_DRIVER`           | sqlite                | `postgres` with `MEDIARR_DB_POSTGRES_URL` for external PG                                              |
| `MEDIARR_LOG_LEVEL`           | info                  | pino level                                                                                             |
| `MEDIARR_MOVIE_ROOT`          | data-dir/media/movies | authoritative Movie library path used by discovery, recovery and representations                       |
| `MEDIARR_SERIES_ROOT`         | data-dir/media/tv     | authoritative Series library path used by discovery, recovery and representations                      |
| `MEDIARR_ADULT_ROOT`          | data-dir/media/adult  | library path of the optional adult domain (off by default; visible only with the adult permission)    |

## Secrets from files (Docker / Kubernetes secrets)

Every secret variable can be supplied as a file instead: set `<NAME>_FILE` to an absolute path,
for example a Docker secret mounted at `/run/secrets/...`. Supported names:
`MEDIARR_SECRET_KEY`, `MEDIARR_SECRET_KEY_PREVIOUS`, `MEDIARR_DB_POSTGRES_URL`,
`MEDIARR_BOOTSTRAP_TOKEN`, `MEDIARR_OIDC_CLIENT_SECRET`, `MEDIARR_RELEASE_PUSH_HMAC_SECRET`,
`MEDIARR_OFFSITE_S3_SECRET_ACCESS_KEY` and `MEDIARR_OFFSITE_PASSPHRASE`.

```yaml
services:
  mediarr:
    environment:
      MEDIARR_SECRET_KEY_FILE: /run/secrets/mediarr_secret_key
    secrets: [mediarr_secret_key]
secrets:
  mediarr_secret_key:
    file: ./mediarr_secret_key.txt
```

The file must hold exactly one non-empty line (one trailing newline is ignored) and at most 64 KiB.
Setting both `<NAME>` and `<NAME>_FILE` is refused at startup, and errors never print the file contents.

## `/config` is sensitive

It holds the database (which stores indexer/download-client credentials — see ADR 0003), the
session signing key and automatic backups. Keep it `0700` (the entrypoint enforces this),
back it up as a unit, and treat those backups as sensitive too.

## Reverse proxy (HTTPS)

Terminate TLS at your proxy (SWAG/NPM/Caddy/Traefik), keep the browser `Origin` intact and set:

```yaml
MEDIARR_SECURE_COOKIES: "1"
MEDIARR_PUBLIC_URL: "https://mediarr.example"
MEDIARR_TRUSTED_PROXIES: "172.18.0.1" # use the actual proxy IP or narrow CIDR
```

`MEDIARR_PUBLIC_URL` must be only scheme + hostname + optional port: no path, credentials, query or
fragment. Passkeys reject raw IP addresses and non-HTTPS origins (except `http://localhost`). Make the
hostname resolve on every device that will use Windows Hello, Touch ID or a hardware key. Forwarded
headers are trusted only from the configured proxy allow-list.

### Optional Unraid-aware scheduling

Mediarr can wait with non-urgent disk-heavy work (archival, integrity scans, upgrades) while Unraid
runs a parity check, rebuilds or clears a disk, or while the mover runs. Imports and interactive work
never wait. It is off unless the array state is mounted read-only:

```yaml
volumes:
  - /var/local/emhttp:/unraid/emhttp:ro
  - /var/run:/unraid/run:ro
environment:
  MEDIARR_UNRAID_STATE_DIR: "/unraid/emhttp"
  MEDIARR_UNRAID_MOVER_PID: "/unraid/run/mover.pid"
```

Mediarr only reads these files. Waiting jobs show the reason ("Unraid is running a parity check;
archival work waits until it finishes") in the job list.

Storage can also show which recently imported files still sit on the cache pool and when the mover
runs (`shareMoverSchedule` from the same `var.ini`). That needs the cache pool mounted read-only and
a map from the library path Mediarr sees to the cache view of the same share:

```yaml
volumes:
  - /mnt/cache/media:/unraid-cache/media:ro
environment:
  MEDIARR_UNRAID_CACHE_MAP: "/media=/unraid-cache/media"
```

Pairs are separated by `;`. Mediarr only checks whether the cache copy exists; it never moves files.

### Optional OpenID Connect / SSO

OIDC is off by default. Register a client at the chosen identity provider with this exact callback:

```text
https://mediarr.example/api/v1/auth/oidc/callback
```

Then configure, for example:

```yaml
MEDIARR_PUBLIC_URL: "https://mediarr.example"
MEDIARR_OIDC_ISSUER_URL: "https://id.example/realms/media"
MEDIARR_OIDC_CLIENT_ID: "mediarr"
MEDIARR_OIDC_CLIENT_SECRET: "${MEDIARR_OIDC_CLIENT_SECRET}"
MEDIARR_OIDC_DISPLAY_NAME: "Company SSO"
MEDIARR_OIDC_SCOPES: "openid profile email"
```

The issuer must use HTTPS except for explicit `localhost` development, and must be entered exactly
as the provider publishes it (issuer comparison is byte-exact — a trailing slash difference will
fail discovery). Discovery must report the same issuer and its endpoints are still fetched through Mediarr's guarded HTTP client. If the IdP is
on a private/LAN address, its configured issuer hostname is explicitly admitted only for this OIDC
client; this does not globally disable private-network SSRF protection.

Mediarr never auto-links by email. Sign in with the local account first, open **Single sign-on** from
the account footer, confirm the local password and complete the provider ceremony. The resulting
identity is bound to `(issuer, subject)`. Local password, TOTP, recovery codes and passkeys stay
available after linking.

By default OIDC authentication does **not** replace local MFA. An MFA-enrolled account continues to
Mediarr's normal TOTP/recovery-code/passkey screen after the IdP. Only when the deployment operator
has verified the provider's semantics should exact assurance values be allowlisted, e.g.:

```yaml
MEDIARR_OIDC_TRUSTED_AMR: "mfa"
# or a provider-specific level:
MEDIARR_OIDC_TRUSTED_ACR: "urn:example:loa:2"
```

Do not configure generic values such as `pwd` as MFA. The mapping is exact and empty by default.
Authorization codes, state and provider session-state query values are redacted from Mediarr's
application logs; reverse-proxy access-log policy remains the proxy operator's responsibility.

### Finish Windows Hello, Touch ID or security-key setup

Before the first ceremony, open **Security → Passkeys** and read the **Passkey readiness** panel
(`GET /api/v1/auth/passkeys/readiness`): it reports secure context, relying-party id, origin match,
proxy trust, secure cookies and the OIDC redirect URI, each with the exact variable to fix. The
manual ceremony checklist is `docs/deployment/PASSKEYS.md`.

1. Open Mediarr through that HTTPS hostname and create/sign in to the admin account.
2. In **Security**, enable TOTP and save the recovery codes. They remain the recovery path if the
   passkey device is lost.
3. Re-verify your identity, enter a passkey label, and choose **This device** for Windows Hello/Touch
   ID or **Hardware security key** for a USB/NFC FIDO2 key.
4. Complete the operating-system prompt. Sign out once and verify password + **Use a passkey** before
   relying on it.

Mediarr never receives a private key, fingerprint, face scan or PIN. Those stay in the platform or
security key; Mediarr stores only the public credential and signature counter.

### Sign-in lockouts and break-glass unlock

Failed password sign-ins are limited per address+username (5), per address (25) and per account
across all addresses (20). Each lock lasts 15 minutes. An account lock never keeps the owner out:
from an address with no failed sign-ins of its own in the last hour, the correct password is still
accepted. If that is not possible, clear the account lock from the host (per-address limits and
sessions are untouched):

```bash
docker exec -u <PUID>:<PGID> mediarr ./node_modules/.bin/tsx src/cli/unlock-login.ts <username>
```

## Backups & disaster recovery

- SQLite: Mediarr writes a **daily consistent snapshot** (`VACUUM INTO`) into
  `/config/backups` with a checksum manifest, keeps the newest 14, and creates an extra
  backup automatically **before every schema migration**. Verify/restore-drill any backup
  from _System → Backups_ — the drill restores into a disposable copy and proves the backup
  opens, migrates and counts.
- PostgreSQL: Mediarr creates scheduled logical `.dr.json` archives and can restore-drill them.
  Keep independent `pg_dump` backups as the operator-controlled disaster-recovery layer. Automatic
  pre-migration snapshots remain SQLite-only.

### Encrypted offsite copy (optional)

Mediarr can keep an encrypted copy of every scheduled backup in an S3-compatible bucket (AWS S3,
Backblaze B2, Wasabi, Cloudflare R2, MinIO, …). Encryption happens inside Mediarr before upload
(AES-256-GCM, key derived with scrypt from your passphrase); the provider never sees the database or
the key. The credentials and passphrase are read only from the environment, never from the database
being backed up, so a restore after losing the server needs this configuration and nothing else.

| Variable | Purpose |
| --- | --- |
| `MEDIARR_OFFSITE_S3_ENDPOINT` | `https://s3.eu-central-1.amazonaws.com`, `https://<account>.r2.cloudflarestorage.com`, … (scheme + host only) |
| `MEDIARR_OFFSITE_S3_BUCKET` | Bucket name |
| `MEDIARR_OFFSITE_S3_REGION` | Signing region (default `us-east-1`; R2 uses `auto`) |
| `MEDIARR_OFFSITE_S3_PREFIX` | Object prefix (default `mediarr/`) |
| `MEDIARR_OFFSITE_S3_ADDRESSING` | `path` (default) or `virtual` host-style |
| `MEDIARR_OFFSITE_S3_ACCESS_KEY_ID` / `MEDIARR_OFFSITE_S3_SECRET_ACCESS_KEY` | Access key with put/get/list on the prefix (secret supports `_FILE`) |
| `MEDIARR_OFFSITE_PASSPHRASE` | At least 16 characters (supports `_FILE`). **Store it separately: without it the offsite copies cannot be decrypted.** |
| `MEDIARR_OFFSITE_S3_ALLOW_HTTP=1` | Explicit acknowledgement for a plain-HTTP LAN endpoint such as MinIO |

A LAN endpoint also needs its host in `MEDIARR_ALLOW_PRIVATE_HOSTS`. Partial configuration refuses
to start. After each scheduled backup Mediarr uploads `<prefix><backup-name>.mbak`; a failed upload
raises an Attention item and never fails the local backup. _System → Backups_ shows the last upload
and verification and can upload the newest backup or **verify the latest offsite copy** (download,
authenticate, decrypt and compare the checksum).

Disaster recovery on a fresh install with the same environment:
`GET /api/v1/system/backups/offsite` lists the copies, `POST /api/v1/system/backups/offsite/fetch`
with `{"key": "mediarr/backup-….mbak"}` downloads and decrypts one into `/config/backups` (never
replacing an existing local backup), and the normal verify, restore drill and restore steps follow.
Use bucket lifecycle rules for offsite retention, and add one that aborts incomplete multipart
uploads after a day: an interrupted upload (crash or network loss) otherwise keeps its parts billed.
Observe mode blocks uploads, verification and fetches like every other write route.

## Upgrades & rollback

Docker is the updater — Mediarr never replaces its own container. On start it:

1. **refuses** to run against a database from a NEWER Mediarr (no silent downgrades);
2. backs up the database before applying pending migrations;
3. takes a migration lock so two containers can't migrate the same database at once;
4. never scans or moves media because the app version changed.

To roll back: start the previous image; if it refuses (schema newer), restore the
pre-migration backup from `/config/backups` first.

## Metrics

`GET /metrics` accepts a Bearer token with the `metrics` scope (issue one under
_System → API tokens_); the session-authenticated `/api/v1/system/metrics` also exists.
Never put tokens in scrape URLs — header only.

## Network-mounted roots (NFS/SMB)

Supported, with caveats the Storage Doctor surfaces: hardlinks usually don't cross the
mount, inode identity may be unstable, and case handling depends on the export. Run a
probe on each root after mounting; imports fail closed rather than guessing.

## Completed-download path mapping

Each network download client needs an explicit mapping in **Settings → Download clients**. “Client
completed path” is the prefix reported by qBittorrent/Transmission/SABnzbd/etc.; “Mediarr completed
path” is the matching mounted directory in the Mediarr container. A shared `/data` convention uses
the same value on both sides. Mediarr fails closed before filesystem access when no mapping applies,
and canonicalizes both the configured root and reported output so traversal and symlink escapes are
not importable.

## FlareSolverr status

FlareSolverr is off by default and opt-in per indexer (owner decision 2026-10-28, DECISION_LOG).
FlareSolverr's request API cannot force Chromium to proxy localhost and link-local destinations, so
page scripts or subresources inside the solver's browser may still reach LAN or loopback addresses.
An indexer therefore delegates to FlareSolverr only when its proxy setting carries an explicit risk
acknowledgement (the checkbox under the indexer's advanced settings). Then Mediarr:

- delegates only GETs whose target host is the indexer's own configured host;
- sends them as `POST {solver}/v1` (`request.get`) through the guarded HTTP client, so a solver on
  the LAN must be listed in `MEDIARR_ALLOW_PRIVATE_HOSTS` like any other LAN integration;
- refuses a solution whose final URL left that host or scheme, a non-`ok` status, or a body over
  the response size limit.

Request headers and login cookies are not forwarded, so FlareSolverr suits API-key indexers
(Torznab/Newznab) rather than logged-in definition indexers. Without the acknowledgement, requests
fail closed as before. Ordinary Torznab/Newznab/RSS/definition requests use Mediarr's guarded HTTP
client directly.

## Optional adult domain

Off by default and invisible to every account without the explicit "Adult content access"
permission (Users & security; administrators are not implied). A permitted administrator enables it
and stores a StashDB API key in the same panel. While disabled, adult search, import, follows and
the wanted sweep do nothing. Adult items, files, events, jobs and notifications never appear in shared
lists, the support bundle, logs or the AI assistant for anyone outside that scope. Notifications and
media-server refreshes for adult items stay off. Backups do contain the adult tables. Give the
download client a distinct category path (Mediarr's default category is `mediarr-adult-*`) so
downloaded files are recognisable.

## Web Push notifications

Off by default. An administrator turns it on under Integrations → "Push notifications on this
device"; Mediarr then creates its own VAPID key pair (the private key is sealed with the master key)
and a "Web Push" notification target whose routing rules pick the events (default: warnings and
above). Each browser or phone subscribes there explicitly and can be removed again.

- Browsers only offer push on pages served over **HTTPS** (or `localhost`). Serve the UI through the
  reverse proxy above with TLS and open it at its `https://` address; plain `http://<host>:8282` shows
  "Needs HTTPS". On iPhone/iPad, add Mediarr to the Home Screen first.
- The container needs **outbound HTTPS** to the browser vendors' push services (for example
  `fcm.googleapis.com`, `updates.push.services.mozilla.com`, `*.notify.windows.com`,
  `web.push.apple.com`). Private/LAN push endpoints are refused.
- Messages are encrypted end to end (RFC 8291); the push service only sees that a message goes to a
  device. A device only receives notifications its user could see in Mediarr (administrators; adult
  items only for users inside the adult scope). Expired subscriptions are removed automatically.
- The VAPID contact the push services see is `MEDIARR_PUBLIC_URL` when it is https; another contact
  (`mailto:` or `https://`) can be set with `PUT /api/v1/notifications/webpush`
  `{"enabled": true, "contact": "mailto:you@example.com"}`.

## Subtitle provider proxy and cookie

Each subtitle provider can be routed through its own HTTP, HTTPS or SOCKS5 proxy and can carry a
cookie copied from your own signed-in browser session (Subtitles → providers). Both are optional,
stored sealed with the master key and never shown again; the cookie is only ever sent to the
provider's own host.

- **Mediarr's own DNS must still resolve the provider to a public address**, even when a proxy is
  used. The proxy resolves the destination itself, so Mediarr resolves each provider host first and
  refuses it when any address is private; a provider name that only resolves inside the proxy's
  network (or not at all from the container) is refused rather than sent blind. Give the container
  working public DNS.
- A proxy on your LAN must be listed in `MEDIARR_ALLOW_PRIVATE_HOSTS`, like any other LAN
  integration. Provider destinations never get that exemption.
- A browser check (Cloudflare challenge, DDoS-Guard, CAPTCHA) is reported, never solved: the provider
  cools down and the guidance asks you to refresh the cookie. Mediarr does not integrate an
  anti-captcha service. An ordinary rate-limit or maintenance answer stays on the normal
  retry/backoff path.

## yt-dlp updates

The image ships a pinned, checksum-verified yt-dlp. Because sites change faster than images, Mediarr
also checks the latest stable yt-dlp release weekly (owner decision 2026-10-28). It downloads it only
from GitHub release hosts, verifies it against the release's `SHA2-256SUMS`, smoke-tests it with
`--version` and installs it under `<data dir>/tools/yt-dlp/`, keeping one previous copy for rollback.
Before every use the installed copy is re-verified; on any mismatch Mediarr uses the bundled version.
The update needs `python3` in the image (present) and a writable data directory;
`MEDIARR_YTDLP_PYTHON` overrides the interpreter. Turn it off, or run it now, on the Creators page.
The first automatic check runs a week after the first start; use "Update now" to check sooner.
Observe/deny-all blocks it like other filesystem writes.

## Deployment identity and verification

A green CI run or a "deployed" message from a pipeline is not proof that the container you are
looking at runs the commit you merged. Mediarr therefore bakes its own identity into the image and
reports it from the running process:

- the Dockerfile writes `/app/build-info.json` (`revision`, `version`, `buildTime`) from the
  `MEDIARR_REVISION` build arg at image build time; `docker-compose.unraid.yml` passes the Gitea
  commit SHA as that arg and as the OCI `org.opencontainers.image.revision` label;
- `GET /api/v1/system/version` (authenticated) returns `revision`, `revisionSource`
  (`env` → `build-file` → `git` → `unknown`), `buildTime`, `startedAt`, `uptimeSeconds` and
  `runtime.schemaCurrent` (every migration this build ships is applied);
- **System → Deployment** shows the running commit (linked to the source forge), image build time,
  process start/uptime and schema currency. `unknown` is rendered as a visible warning, never hidden;
- `GET /api/v1/system/health` (unauthenticated, container healthcheck) is deep: `database`,
  `data-dir`, `secrets-key`, `migrations` (pending → unhealthy; newer-build rows → degraded),
  `jobs` (engine stopped → degraded; no poll for 20× its interval → unhealthy) and `web-assets`
  (missing `index.html` when the SPA is served → unhealthy). It discloses check names and status
  only.

Verify a deployment from a checkout of the repository:

```sh
MEDIARR_API_TOKEN=… node scripts/verify-live-deploy.mjs   --url http://mediarr.example:9494   --expect origin/master   --inspect "ssh host docker inspect mediarr --format '{{index .Config.Labels \"org.opencontainers.image.revision\"}}'"
```

The gate passes only when deep health is green, the live `revision` equals the expected commit,
the schema is current, the optional container label agrees and the web shell is served. Exit code
`1` means a mismatch (do not trust the deployment); `2` means the check itself could not run.
