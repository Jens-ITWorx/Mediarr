# External completion monitoring

FE076 optionally pings an administrator's HTTPS endpoint after a selected scheduled task succeeds.
An external monitor must be created and armed by its owner. Mediarr cannot report its own total
outage, so missing pings are evaluated by that independent service.

Targets are disabled by default. The administrator selects distinct registered interval schedules
of at least six hours (for example daily backups) and a separate ping URL for each. The URL can
contain a bearer credential in its path: it is sealed as one credential envelope, never read back,
never placed in the outbox and participates in existing encryption-key validation/rotation. Blank
existing fields retain their URL; revision conflicts require an explicit reload and retry. Disabling
an existing target remains possible without decrypting its old credential.

The shared operations job observes recent, scheduler-owned `succeeded` jobs once per minute and
queues bounded delivery intents through the existing outbox. Failed jobs, manual runs, historical
completions before configuration, changed generations/schedules/targets and receipts older than
ten minutes do not send success pings. Observe/current runtime authority gates configuration and
external dispatch. A delayed expired intent settles without a ping, so resuming an old queue cannot
pretend a recent task ran. Outbox dead-lettering raises existing generic operator Attention.

Each fresh completion is recorded once locally, with one HTTP attempt, a five-second deadline,
4 KiB response limit and no redirects or transport retries. A crash after remote acceptance but
before local acknowledgement can still cause an ambiguous repeated ping: this is an at-least-once
notification, never exactly-once remote execution. No title, path, account, job payload or diagnostic
log is sent; the request is an empty GET to the configured URL. Non-success responses and known
Healthchecks `not found`/`rate limited` responses are not acknowledgements.

Completion means the scheduler job reached its existing successful terminal state; it does not
certify every domain result, media byte or downstream provider. Configure a separate external check
and suitable expected interval/grace for each important schedule. A passing HTTP acknowledgement
does not prove the external service is armed or will alert. Real endpoint delivery and an intentionally
missed-task/outage demonstration remain owner-environment acceptance gates.

The request contract follows the primary [Healthchecks Pinging API](https://healthchecks.io/docs/http_api/).
Other monitoring services may use their compatible HTTPS ping endpoint. Mediarr does not create
external checks, infer an endpoint, or alter the deployment's private-host allowlist.
