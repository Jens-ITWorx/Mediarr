# ADR 0006 — Dependency license classification (not "copyleft = incompatible")

Date: 2026-08-25 · Status: accepted (owner clarification, MASTER_TODO §25)

## Context

Mediarr is AGPL-3.0-only. The earlier license review (`LICENSE_REVIEW.md`) implied that
copyleft dependencies are "automatically incompatible with AGPL." That is legally wrong: many
copyleft licenses (LGPL, MPL-2.0, and GPL/AGPL themselves) are perfectly compatible with an
AGPL-3.0 distribution. Conflating "copyleft" with "incompatible" would wrongly reject valid
dependencies and misstate the law.

Separately, the owner may still choose a **stricter project policy** than the license requires.

## Decision

The license gate classifies each production dependency into:

- **approved-permissive** — MIT, ISC, BSD-2/3, 0BSD, Apache-2.0, BlueOak-1.0.0, Unlicense,
  CC0-1.0, OFL-1.1, Zlib, Python-2.0, MIT-0. Always allowed.
- **approved-compatible-copyleft** — LGPL-2.1+/3.0+, MPL-2.0, GPL-2.0+/3.0+, AGPL-3.0 (i.e.
  copyleft licenses that ARE compatible with distributing an AGPL-3.0 work). Legally permitted;
  **held for manual review** under the project policy below rather than auto-passed.
- **prohibited** — licenses genuinely incompatible with AGPL-3.0 distribution or with
  redistribution (e.g. SSPL, CC-BY-NC/ND, "no commercial", proprietary/no-license-grant).
  Hard fail.
- **manual-review** — anything not in the above sets, or an ambiguous SPDX expression. Hard
  fail until a human classifies it.
- **unknown** (UNKNOWN/UNLICENSED/empty) — **hard fail, always.**

### Owner/project policy (stricter than AGPL requires)

> Production (distributed) dependencies MUST be **approved-permissive**.

This is a deliberate project choice for redistribution simplicity and downstream freedom, NOT
an AGPL legal requirement. `approved-compatible-copyleft` deps are lawful but require an
explicit owner exception recorded in the Decision Log before shipping. The gate enforces the
policy for production deps; dev/build-only tooling is exempt (not distributed in the image).

Do not add dependencies merely to exercise the classifier.

## Consequences

- `scripts/generate-sbom.sh` implements the five-way classification; unknown = hard fail;
  prohibited/manual-review = fail; compatible-copyleft in production = fail-with-guidance
  (needs a Decision-Log exception); permissive = pass.
- `LICENSE_REVIEW.md` reworded: it states the classification and the project policy, and no
  longer claims copyleft is inherently AGPL-incompatible.
