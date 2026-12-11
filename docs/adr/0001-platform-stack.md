# ADR 0001 — Platform stack selection (M01)

Date: 2026-08-24 · Status: accepted

## Context

`TARGET_ARCHITECTURE.md` names technology families and requires verifying current stable
versions from official sources at M01 execution time. Versions verified against the npm registry
(dist-tags) and `process.release.lts` on 2026-08-24.

## Decision

| Concern | Choice | Verified version | Notes |
|---|---|---|---|
| Runtime | Node.js | 24.x (LTS "Krypton"; host 24.18.1) | container base image pinned at M16 |
| Language | TypeScript | ~5.9.3 | **Revisit trigger fired at M01:** 7.0.2 (`latest`, native compiler) typechecks the whole workspace, but typescript-eslint 8.67 hard-refuses TS 7 and the 6.0 bridge line is still beta. Pinned to the mature 5.9 stable line; upgrade to 7.x when typescript-eslint supports it. |
| Backend | Fastify | 5.12.1 | with `fastify-type-provider-zod` 7.x |
| Validation/contracts | Zod | 4.4.3 | shared runtime contracts in `packages/contracts` |
| Logging | Pino | 10.3.1 | structured, redaction paths mandatory |
| SQL | Kysely | 0.29.5 | one repository abstraction; no ORM |
| SQLite driver | better-sqlite3 | 13.0.3 | default DB |
| PostgreSQL driver | pg | 8.23.0 | first-class optional |
| Password hashing | @node-rs/argon2 | 2.1.0 | prebuilt binaries (no node-gyp on Windows dev host) |
| Frontend build | Vite | 8.2.2 | |
| UI runtime | React | 19.2.8 | |
| Styling | Tailwind CSS | 4.3.3 | tokens live in CSS `@theme`; visual identity deferred to M11 |
| Routing | @tanstack/react-router | 1.x | |
| Data | @tanstack/react-query | 5.x | |
| Tables/virtual | @tanstack/react-table 9.x / react-virtual 3.x | | adopted when real screens need them (M12) |
| Animation | motion | 13.x | adopted at M11 |
| Tests | Vitest | 4.1.11 | 5.0 still RC — not adopted |
| Lint/format | ESLint 10 + Prettier 3 | | flat config |
| Workspace | pnpm | 10.33 | `apps/*`, `packages/*` |

## Consequences

- No Express/React-Router donor carryover; donor web/server are reference only.
- OpenAPI 3.1 generated from Zod schemas at the Fastify boundary (single source of truth).
- i18n/PWA readiness: shared `Intl`-based formatting primitives and a message-catalog seam from
  M01; a service worker is deliberately **not** added until M11/M12 decides offline semantics
  (risk: offline replay of destructive intent).
- Project license intentionally UNLICENSED/private until the human licensing decision
  (`LICENSE_POLICY.md`); release blocker recorded for M16.
