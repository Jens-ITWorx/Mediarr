# ADR 0003 — Download-client / integration credentials at rest

Date: 2026-08-25 · Status: accepted (revisit post-1.0)

## Context

Indexer API keys, download-client passwords and integration tokens live in the Mediarr
database. The M05 review raised the question of encrypting them at rest. Options considered:

1. **AES-GCM encryption keyed from `secret.key`** — protects against exfiltration of the DB
   file alone, but the key sits beside the database in the same data dir (and in the same
   backups), so a filesystem-level attacker gets both. Adds real failure modes: key
   loss/rotation bricks every stored credential; partial coverage (old rows plaintext, new
   encrypted) during migration windows is worse than either endpoint.
2. **OS keychain / external secret store** — wrong fit for the Unraid/Docker single-container
   deployment target.
3. **Plaintext columns, defense at the boundary** — what Sonarr/Radarr/Prowlarr/Bazarr and the
   donor all ship. Protection comes from: file permissions on the data dir, aggressive
   redaction at EVERY egress (API responses, logs, migration reports, support bundles — all
   tested), scoped tokens instead of the master credential for machine consumers, and secret
   REFERENCES (never values) in config exports.

## Decision

Option 3 for 1.0. The database file is treated as sensitive-at-rest exactly like `secret.key`
beside it; all egress paths redact (test-enforced in compat/migration/ops suites). At-rest
envelope encryption is a post-1.0 candidate ONLY as an all-at-once migration with explicit
key-escrow UX — never a half-covered state.

## Consequences

- Deployment docs (M16) must state: the data dir is secrets — mode 0700, backups inherit
  sensitivity.
- Any future encrypted-at-rest work starts from this ADR's failure-mode list.
