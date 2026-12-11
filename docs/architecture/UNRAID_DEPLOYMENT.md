# Unraid-First Deployment

## Default container contract

Recommended volumes:
- `/config` — Mediarr config/database/backups/logs;
- `/data` — a common parent for downloads and libraries where feasible.

A single `/data` tree greatly improves hardlink correctness because `/data/torrents` and `/data/media` can share one Docker mount and filesystem identity.

Environment support should include PUID, PGID, UMASK, TZ, port/listen configuration and explicit trusted proxy/origin settings.

## Community Applications

M15/M16 must provide a polished CA template with:
- descriptions written for non-experts;
- recommended volume strategy;
- migration warning/backup step;
- healthcheck;
- update instructions;
- optional PostgreSQL notes.

## Upgrade safety

On startup upgrade:
- refuse incompatible downgrade/migration paths;
- backup DB before irreversible schema migration;
- migration lock;
- health after migration;
- rollback instructions when possible;
- never scan/move files simply because the app upgraded.

Docker/Unraid is the updater: Mediarr must not silently self-replace its running container. The UI may show an Upgrade Advisor with current/new version, migration impact, backup status and release notes.

## Unraid validation scenarios

Test at least:
1. `/data` common mount with hardlinks working;
2. split `/downloads` + `/media` mounts where hardlinks fail and UI explains why;
3. different underlying filesystem/device;
4. wrong UID/GID permissions;
5. remote download client path mapping;
6. cache→array mover interactions/reconciliation considerations;
7. XFS/Btrfs/ZFS filesystem capability differences;
8. SMB/NFS-backed roots with diagnostic mount-option warnings;
9. case-fold/collision and symlink boundary fixtures.
