# Operations, Resilience, Configuration and Recovery

## 1. Filesystem operation journal

Every destructive or state-changing file operation is a durable saga/journal.

Step lifecycle:
`planned → precondition_verified → executing → postcondition_verified → committed`

Failure states distinguish uncertain execution from known failure. Recovery inspects actual filesystem state before retrying.

Cross-device move is explicitly:
1. copy to safe temporary/target path;
2. flush/close;
3. verify size and optional hash according to policy;
4. atomically place/rename where possible;
5. verify target;
6. unlink source only when source retention policy allows.

Never assume a thrown error means no mutation occurred.

## 2. Minimum free space and reservations

Storage policies include:
- hard minimum free space;
- estimated temporary duplication cost;
- active import reservations to reduce races;
- separate archive-extraction estimate;
- fail-closed when safe capacity cannot be established.

## 3. Torrent seed contract

For every Mediarr-owned torrent persist an effective lifecycle contract derived from:
- tracker/indexer minimum ratio;
- tracker/indexer minimum seed time;
- pack seed time where relevant;
- user's stricter policy;
- client capabilities;
- cross-seed/reference state if known.

Cleanup or source deletion is forbidden while an unmet contract requires the data. UI explains the obligation and remaining state.

Optional managed lifecycle actions can tag/categorize Mediarr-owned torrents, identify unregistered/stalled jobs and remove job records/data only under explicit policy. General download-client housekeeping remains optional and scoped.

## 4. Desired-state Config Studio

Configuration layers:
1. built-in defaults;
2. curated/TRaSH/preset source;
3. instance policy;
4. library/domain override;
5. explicit local override.

Support:
- versioned snapshot/export/import in a documented format;
- secret references (`env`, secret store, mounted file) rather than secret plaintext in export;
- semantic diff;
- validation;
- plan/apply workflow;
- rollback;
- drift detection;
- provenance for every effective setting;
- migration between schema versions.

The GUI and declarative configuration operate on the same typed configuration model.

## 5. Backup and disaster recovery

Default installation includes scheduled local backups of configuration/database and required manifests.

SQLite:
- use a consistent online backup mechanism, not a blind copy of an actively changing database.

PostgreSQL:
- use an explicit dump/restore strategy with version metadata.

Backups include:
- schema/app version;
- non-secret config snapshot;
- encrypted/secure secret handling metadata;
- database;
- manifests needed to validate restore.

Capabilities:
- retention policy;
- integrity verification;
- optional encrypted S3-compatible/offsite replication;
- restore preview;
- restore into disposable validation target;
- recovery documentation.

## 6. Redacted support bundle

One-click bundle may include:
- app/build/schema version;
- sanitized configuration;
- integration capability/health summaries;
- recent structured logs;
- selected activity/job traces;
- Storage Doctor topology report with sensitive paths optionally redacted;
- migration status;
- system/platform information.

Secrets, passkeys, cookies, API keys and raw personal/request data are excluded or aggressively redacted.

## 7. Notification/event mesh

All external deliveries use the durable outbox and adapter contracts.

Preserve/evaluate adapters for:
- generic webhook;
- Discord;
- Slack;
- Telegram;
- Pushover;
- Matrix;
- SMTP/email;
- SMS/Twilio-style adapter where explicitly configured;
- Web Push;
- local script hooks;
- ntfy/Gotify/Apprise/Notifiarr-class integrations where useful.

Per route support:
- event filters;
- severity;
- template;
- quiet hours;
- digest vs immediate;
- deduplication;
- retry/backoff;
- delivery history/test.

## 8. Hardened outbound HTTP platform

Adapters use a shared network layer with:
- connect/read/overall timeouts;
- bounded retries with jitter where idempotent;
- circuit breaking;
- per-host concurrency;
- rate-limit cooperation;
- proxy support;
- TLS verification by default;
- DNS rebinding and SSRF protections for server-side fetches;
- configurable trusted private-network exceptions for explicitly configured self-hosted services;
- redacted structured telemetry.

Image proxy/fetching uses strict destination validation and size/type limits.
