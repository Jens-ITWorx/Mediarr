# Migration Strategy

## Principles

Migration must be explicit and reversible at the configuration/database layer. Never reorganize media merely because settings were imported.

## AoNarr one-way migration

The donor's 40-table schema is a source format, not the new schema. Write a transformation pipeline:
1. backup old DB/config;
2. introspect version/schema;
3. read old entities into versioned migration DTOs;
4. transform to new domain identities/policies;
5. write new schema in a transaction/batches;
6. reconcile counts and relationships;
7. emit skipped/conflicted report;
8. optionally run read-only filesystem reconciliation.

Do not keep awkward new tables solely to make AoNarr migration easy.

## *Arr migration center

Support current APIs/config exports where lawful/practical for:
- Sonarr;
- Radarr;
- Lidarr;
- Prowlarr;
- Bazarr;
- Readarr where still available.

Import dimensions should include more than library contents:
- monitored state;
- root folders;
- quality profiles;
- custom formats/scores;
- naming;
- delay/media settings;
- indexers;
- download clients;
- tags;
- lists/exclusions;
- subtitle profiles/providers when mappings exist.

Always show preview/diff, unsupported settings and conflicts. Include naming/file-management, search/hunt semantics, seed policies and per-indexer settings when mappable—not only profiles/entities.

Migration must record source application/version and a mapping provenance report so later troubleshooting can explain how each effective setting was derived.

## Seerr

Do not import Seerr into Mediarr. Keep it and reconfigure its Sonarr/Radarr services to Mediarr compatibility personas. Provide a setup assistant, not a migration away from Seerr.
