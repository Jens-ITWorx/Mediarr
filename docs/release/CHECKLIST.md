# Release checklist

Mediarr is pre-1.0. This checklist describes what a tagged release must satisfy. A box is only
checked with evidence from the exact revision being released; skipped live or hardware tests count
as missing evidence, never as passes.

## Engineering gates (every release candidate)

- [ ] `bash scripts/ci.sh` passes on the exact release revision (lint, typecheck, SQLite test lane,
      dependency audit, secret scan, license gate, release rendering)
- [ ] PostgreSQL test lane passes (`TEST_POSTGRES_URL` set)
- [ ] Web production build stays within the bundle budget
- [ ] Browser acceptances pass (`pnpm web:acceptance` and the other `web:acceptance:*` scripts)
- [ ] Container image builds and its health endpoint reports healthy
      (`/api/v1/system/health`)

## Upgrade and data safety

- [ ] Fresh install → first administrator → backup → restore drill succeeds
- [ ] Upgrade from the previous release migrates cleanly; database migrations are forward-only, so a
      downgrade requires restoring the pre-upgrade backup
- [ ] Observe mode performs no file mutations on a populated test library
- [ ] Journaled import/move/delete plans can be reviewed and recovered after an interrupted run

## Release artifacts

- [ ] SBOM for the final image (`bash scripts/generate-sbom.sh`) and bundled tool inventory
- [ ] Vulnerability report for the final image
- [ ] Corresponding source and notices for distributed binaries (see `docker/licenses/README.md`)
- [ ] Checksums and immutable image digest published with the release
- [ ] Signing and provenance attestation (once a signing identity is chosen)
- [ ] Version bumped through `scripts/release-version.mjs`; release notes written
- [ ] Unraid template rendered from `unraid/` (`node scripts/render-unraid-template.mjs`)

## Open before a public 1.0

- Final Mediarr mark/icon (the current icon is a placeholder; see `release.config.json`)
- Public registry destination and signing identity
- Physical arm64 install / migrate / backup-restore acceptance
