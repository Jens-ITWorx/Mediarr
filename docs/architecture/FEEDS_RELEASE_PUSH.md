# Durable Feed Catch-up + Release Push — Architecture (M32)

Mediarr's durable realtime/external acquisition-ingress boundary. Package `@mediarr/acquisition`
(`feeds.ts`, `release-push.ts`). Migration: `0027_feeds_release_push`.

## Canonical candidate identity

`candidateKey(release)` = infohash → guid → normalized title. One stable identity across every ingestion
path (multiple feed pages, multiple indexers, feed + push), so a candidate is never acquired twice
merely because the path differs.

## Durable feed catch-up (`FeedCatchup`, migration 0027)

- `feed_cursors` — per-feed cursor: `last_seen_key`, `last_pub_at`, `last_poll_at`, `gap_detected`,
  `catchup_state`.
- `feed_seen` — durable dedupe ledger (`feed_id`, `candidate_key`).
- `process(feedId, page, {maxItems})` — idempotent: returns only genuinely NEW items (not in the ledger),
  updates the cursor, and flags an **unrecoverable gap** when the cursor's last-seen item is no longer on
  the page (older items rolled off). Bounded (`maxItems` + `remaining`) — never an unlimited historical
  backfill; a provider that can't support catch-up surfaces the gap rather than being hammered.
- Wired into `rssSyncOnce` behind a flag (on in the runtime `rss.sync` job): restart-safe cursors +
  cross-run dedupe + gap detection. The existing grab-history idempotency is preserved (the acquisition
  e2e is unchanged).

## Release Push (`ReleasePushService`)

An external candidate (autobrr, …) is **evidence, not a trusted download instruction**:

```
push → authenticate → validate → normalize (parseRelease) → identify (match monitored movie/episode)
     → decision (effective minimum resolution from policy + duplicate guard)
     → accept (enqueue acquire.search — the NORMAL decision flow) | reject (explainable reason)
     → audit (release_push_events)
```

- **Auth**: ingress lives OUTSIDE the session-guarded `/api/v1` prefix (like `/metrics`, `/compat`) and
  always requires a `release-push` scoped Bearer token — never the admin session/key. Body size limit
  (64KB), per-token sliding-window rate limit and Zod schema validation remain in place.
- **Idempotency/replay**: an `x-idempotency-key` replays the prior live outcome — no double acquire.
- **Observability**: every ingress records source, received time, candidate, validation, identity
  result, policy result, accepted/rejected + reason, acquisition result, dry-run, correlation id and
  token id (actor). Rejections are explainable, never a bare HTTP 200.
- **Dry-run** (`/release-push/test`): shows would-match / would-score / would-acquire; performs NO
  acquisition. A dry-run does not consume its idempotency key, so the same signed key can be used for
  the subsequent live push.

## Optional HMAC defense-in-depth (R1)

HMAC is disabled by default. It **supplements** the scoped token; it never replaces it.

Configuration:

- `MEDIARR_RELEASE_PUSH_HMAC_MODE=off|required` (default `off`).
- `MEDIARR_RELEASE_PUSH_HMAC_SECRET=<at least 32 characters>`.
- `MEDIARR_RELEASE_PUSH_HMAC_MAX_SKEW_SECONDS=300` (bounded 30–900 seconds).

`required` without a secret is a startup configuration error. When required, both `/release-push` and
`/release-push/test` require all of these headers:

- `x-idempotency-key`: non-empty, at most 512 characters.
- `x-mediarr-timestamp`: Unix time in seconds (10 digits) or milliseconds (13 digits), within the
  configured absolute clock-skew window.
- `x-mediarr-signature`: `sha256=<64 lowercase-or-uppercase hex characters>`.

The HMAC algorithm is **HMAC-SHA256**. The signed UTF-8 message is exactly:

```
<timestamp>.<idempotency-key>.<canonical-json-body>
```

`canonical-json-body` recursively sorts object keys lexicographically, preserves array order, omits
undefined object fields and otherwise uses JSON values without whitespace. Importantly, signing is over
the JSON body the sender actually submits. The optional `source` field is defaulted to `release-push`
**after** authentication so omission does not silently rewrite the signed body.

The server first performs strict signature encoding/length validation, then compares the SHA-256 bytes
with `timingSafeEqual`. Missing, stale or tampered authentication produces one generic 401 response;
ingress does not reveal which HMAC component failed. The signature header is included in application-log
redaction. The configured secret is a `Secret` value and is never returned by the API.

Binding the idempotency key into the signature means changing a retry key invalidates the signature.
A captured signed request also expires when its timestamp leaves the freshness window. A valid retry
inside the window still resolves through the existing durable idempotency ledger and therefore cannot
create a second logical acquisition.

Authenticated administrators can inspect `GET /api/v1/release-push/security`. It reports only the HMAC
mode, whether a secret is configured, algorithm, required header names, freshness window,
canonicalization and signing-message format. It never returns the secret or ciphertext.

## Routes

- `POST /release-push` — scoped token; plus HMAC when configured; 202 accepted / 200 policy-rejected.
- `POST /release-push/test` — same authentication contract, dry-run only.
- `GET /api/v1/release-push/security` — admin, secret-free ingress diagnostics.
- `GET /api/v1/release-push/events` — admin audit.
- `GET /api/v1/feeds/cursors` — admin cursor/gap state.

## Tests & gates

Core Release Push coverage retains token auth, explainable policy rejection, accept→normal decision
flow, DENY_ALL suppression, idempotency replay, dry-run and audit. R1 HMAC coverage adds fail-closed
configuration, deterministic canonicalization, scoped-token coexistence, unsigned/incomplete rejection,
stale timestamp rejection, body/idempotency tamper rejection, valid signed acquisition, replay safety,
dry-run authentication without idempotency consumption, and secret-free diagnostics.

No live autobrr acceptance is inferred from contract tests. A real external sender remains an explicit
live integration gate when an operator configures it.
