# Target Architecture

## System diagram (M00)

```mermaid
flowchart TB
    subgraph External["External products (never replaced)"]
        SEERR[Seerr]
        TDARR[Tdarr]
        MS[Plex / Jellyfin / Emby]
        DL[qBittorrent / SABnzbd / Transmission / Deluge / NZBGet]
        IDX[Indexers / Trackers]
        META[Metadata providers]
        SUBP[Subtitle providers]
    end

    subgraph Mediarr["Mediarr container"]
        subgraph Edge["API / UI edge"]
            UI[Web UI / PWA]
            API[Versioned API + OpenAPI 3.1]
            COMPAT[Seerr compatibility personas<br/>Sonarr/Radarr facades]
        end
        subgraph Core["Domain core"]
            DOM[Domain aggregates<br/>capability-driven media domains]
            IDG[Identity & Metadata Graph<br/>aliases · provenance · locks]
            POL[Release Intelligence + Policy<br/>parser · CF · profiles · Decision Inspector]
            PLAN[Federated Search Query Planner]
            HUNT[Hunt Engine<br/>campaigns · budgets · attempt ledger]
        end
        subgraph Work["Durable work plane"]
            JOBS[SQL-backed Job Engine<br/>leases · retry · progress]
            EVT[Domain events / Activity Trace]
            OUTBOX[Integration outbox]
        end
        subgraph Data["Data plane (fail-closed)"]
            JRNL[File Operation Journal<br/>copy→verify→unlink · hardlink-first]
            IMP[Import Engine + Naming Engine]
            TRUTH[Media Truth Engine<br/>ffprobe · reanalysis]
            TOPO[Storage Topology Doctor]
        end
        NET[Hardened outbound HTTP<br/>SSRF · budgets · circuit breakers]
        DB[(SQLite default /<br/>PostgreSQL first-class)]
    end

    SEERR --> COMPAT --> DOM
    UI --> API --> DOM
    DOM --> IDG & POL
    POL --> PLAN --> NET --> IDX
    HUNT --> PLAN
    DOM --> HUNT
    JOBS --> IMP --> JRNL
    IMP --> TRUTH
    JOBS --> EVT --> OUTBOX
    NET --> META & SUBP & TDARR & MS & DL
    Core --> JOBS
    Mediarr --> DB
```

## Deployment shape

Default home/Unraid deployment is a single Mediarr container exposing web/API and internal durable workers/scheduler, with `/config` and a recommended unified `/data` mount. SQLite is default. PostgreSQL is an optional first-class database for advanced deployments.

No mandatory Redis, RabbitMQ or Kubernetes.

## Logical modules

Recommended workspace direction:

```text
apps/
  web/
  server/
packages/
  domain/
  identity-metadata/
  contracts/
  database/
  jobs/
  events/
  networking/
  storage/
  import-engine/
  naming/
  media-analysis/
  download-clients/
  indexers/
  search-engine/
  hunt-engine/
  release-engine/
  policy-engine/
  subtitles/
  media-servers/
  integrations/
  notifications/
  auth/
  ui/
  config/
  testing/
```

Do not create packages merely to match this list. Create them when ownership/boundaries are real.

## Frontend target family

At M01 verify current stable versions from official sources, then select a coherent stack in this family:
- current React stable;
- current Vite stable;
- TypeScript current stable;
- Tailwind current stable;
- shadcn/ui primitives using the best current accessible primitive backend;
- TanStack Router, Query, Table and Virtual where stable APIs fit;
- Motion for meaningful animation;
- Zod or equivalent shared runtime contracts;
- one coherent icon family.

Keep the client PWA-capable and i18n-ready from foundation even if English is the only initial product language. Localize dates, times, numbers and storage units through shared primitives.

The component library is an accessibility/behavior foundation, not Mediarr's visual identity.

## Backend target family

At M01 verify current stable versions:
- Node current supported LTS;
- Fastify current stable or documented equivalent if materially superior;
- TypeScript;
- Kysely or documented typed SQL alternative;
- Pino structured logging;
- OpenAPI 3.1 generated/validated against runtime contracts.

All outbound integrations use a shared hardened network layer rather than bespoke `fetch` behavior.

## Data access

One domain repository layer supports SQLite and PostgreSQL. Dialect-specific features live behind explicit capabilities. Migrations are ordered, reviewable and deterministic. No runtime accumulation of ad-hoc `ensureColumn` patches.

For large/searchable collections, use SQLite FTS5 and PostgreSQL-native full text/trigram capabilities behind one search repository contract where appropriate.

## Identity and metadata

Mediarr IDs are stable internal identities. Provider IDs are versioned aliases. Metadata supports field-level provenance/manual locks/fallback. See `SEARCH_HUNT_IDENTITY.md`.

## Work/event model

Business events are durable enough for trace/history and integration delivery. Avoid overbuilt event sourcing unless evidence justifies it. Distinguish:
- domain events used for audit/automation;
- durable jobs/campaigns used for work;
- filesystem operation journal used for file mutation safety;
- integration outbox used for reliable external delivery.

## Adapter/extension model

Every external system implements typed capability contracts for metadata, indexer, downloader, subtitle, media server, notifications or auxiliary integrations. Internal adapters are registry-driven and testable. Do not commit to arbitrary executable third-party plugins until sandbox/security/versioning questions are solved. Declarative definitions are preferred where they can express the integration safely.

## API

Versioned API contracts. UI is a client of the same application/domain layer, not a privileged place for business logic. Compatibility facades (Seerr Sonarr/Radarr personas) are separate adapters and may not distort core domain models.

## Security boundary

Treat all remote metadata/indexer/artwork/webhook inputs as untrusted. Centralize path validation, HTML/text sanitization, outbound SSRF protections, secret redaction and request correlation.

## Performance

- server-side filter/sort/page for large libraries;
- virtualization for dense UI;
- route splitting;
- query caching/prefetching;
- image proxy/cache with bounded sizes and SSRF-safe fetches;
- background tasks off request paths;
- explicit large-library synthetic dataset gate;
- per-storage I/O concurrency for expensive analysis/import work;
- streaming federated-search results so slow indexers do not block fast ones.
