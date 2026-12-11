# Tdarr and External System Integrations

## Tdarr

Mediarr does not transcode. Optional integration can:
- connect/test;
- show Tdarr health/nodes/job summary;
- trigger a configured Tdarr flow after import;
- mark file as post-processing;
- receive/poll completion;
- re-run file analysis after output replacement;
- prevent a quality/upgrader race while Tdarr legitimately mutates a file.

## Media servers

Adapter contract for Plex/Jellyfin/Emby includes capability discovery. Desired features:
- connect/test/version;
- library enumeration/mapping;
- targeted refresh where supported;
- webhook ingestion;
- watched/recent state where supported;
- reconcile Mediarr inventory vs server inventory;
- link out to server UI.

## Optional ecosystem integrations

Prefer adapters/hooks over unnecessary replacement:
- cross-seed: expose acquisition/import events and integration health;
- RomM: library/metadata handoff for ROMs;
- Kavita/Komga/Audiobookshelf/Calibre: domain-specific refresh/reconciliation when it materially improves workflows;
- notification services through one provider interface.
