# Contributing to Mediarr

Thank you for helping improve Mediarr. Start with a focused issue or proposal, keep changes small,
and explain the user-visible behavior and safety impact.

## Local checks

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

Add tests for changed behavior. Use synthetic credentials and media fixtures only. Do not commit
`.env` files, databases, logs, private URLs, library paths or production data.

## Design boundaries

- Preserve journaled, capability-gated and reversible file operations.
- Keep outbound-network destinations and redirects under explicit SSRF policy.
- Do not weaken authentication, MFA, token expiry or secret redaction for convenience.
- Treat the public repository as untrusted input to CI; public workflows get no deployment access.
- Do not edit or redistribute the private donor snapshot.

By contributing, you agree that your contribution is licensed under `AGPL-3.0-only`.
