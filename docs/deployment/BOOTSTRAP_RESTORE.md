# Restore before account creation

This SQLite setup flow restores a local Mediarr database backup before a new account is created.
Place the existing backup `.db` and its matching `.manifest.json` in the configured data directory's
`backups` folder using the deployment owner's normal recovery procedure. Keep the original encryption
key configured separately. The UI accepts a listed backup name, never an arbitrary host path or key.
PostgreSQL pre-account restore remains unavailable through this flow; use the PostgreSQL database
recovery procedure.

Production and installations with a configured bootstrap token require that token. Tokenless
development setup is restricted to the direct loopback socket, without trusting forwarded IP headers.
The installation must contain no accounts when previewed, staged, and activated at startup.

Preview verifies full file SHA-256, SQLite integrity, the archived migration ledger and the stored
encryption-key fingerprint. `keyFingerprintCompatible` reports this exact fingerprint comparison;
it does not certify every historical encrypted value. Archives without a stored matching fingerprint,
unknown migration versions, inconsistent manifests or SQLite sidecars require the normal recovery
procedure. Restored key-health checks remain authoritative for individual encrypted values.

Confirmation returns `202` and `restartRequired: true`. It does not restart a container or supervisor.
The deployment owner must stop the current instance and start it again through the usual deployment
controls. Do not run two instances against the same database. Startup activates before opening the
database, running migrations or starting workers. Observe is written into the restored copy first.
After restarting, reload the page and sign in with the restored credentials. A backup with zero
accounts restores its settings and leaves ordinary account creation available after restart.

Media files are not included or restored. Verify mounted roots, provider/client connectivity,
credentials and current filesystem ownership in Observe before enabling automation.

## Interrupted staging or activation

The immutable historical backup is retained. Each attempt owns a private
`.bootstrap-restore-<id>` directory under the data directory. Only the atomically published
`.bootstrap-restore.pending.json` marker blocks account creation. An attempt interrupted before
publication is retained for inspection and does not block setup. The marker is published only after
copy verification and flushed receipts. File sync is used on every platform; Node does not expose
directory fsync on Windows.

Startup preserves the empty installation database beside its configured path as
`<database>.before-bootstrap-<id>`, including existing WAL/SHM sidecars. Publication uses exclusive
hardlinks, so an existing occupant is never overwritten. The snapshot, activation/completion receipts
and preserved empty database remain recoverable. A completed publication interrupted before marker
cleanup resumes only when its receipt and the actual database SHA still match.

If startup refuses, the deployment owner should retain the marker, attempt directory, live database,
sidecars and any aside together. Review the reported condition before another activation attempt:

- Accounts now exist: this flow must not replace that installation. Resolve which installation is
  authoritative using the normal reviewed recovery procedure.
- Key, database path, schema or SHA changed: restore the reviewed configuration/input or investigate
  the drift. A fresh preview is required for a different backup.
- A different occupant, incomplete activation receipt or changed completed database is present:
  inspect the retained files and receipts before choosing a recovery source. Automatic overwrite or
  guessed completion is deliberately refused.
- The filesystem cannot create exclusive hardlinks: arrange a supported recovery location/procedure;
  the flow does not fall back to a non-atomic overwrite.

Do not clear a marker or remove an aside blindly to make startup continue. There is no cleanup or
cancel API granting removal authority. Resume only after the owner has identified the preserved
installation and the intended verified snapshot, closed all database users, and resolved the precise
failed condition. No recovery commands are executed by this guide.
