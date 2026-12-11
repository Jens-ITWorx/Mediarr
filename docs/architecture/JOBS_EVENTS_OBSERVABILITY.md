# Jobs, Events and Observability

## Durable job state

Each job record should capture:
- ID/type;
- owner/domain/resource references;
- priority;
- queued/start/end timestamps;
- status;
- progress current/total/unit;
- human-readable phase;
- idempotency key;
- retry attempt/max/backoff;
- lease/heartbeat;
- cancellation request;
- timeout/deadline;
- parent/child links;
- structured result/error;
- correlation/trace IDs.

Workers recover abandoned leases after process restart. Jobs that cannot safely replay must explicitly implement a reconciliation step. File mutations additionally use the dedicated File Operation Journal; a generic job retry is not sufficient proof of filesystem safety.

## Scheduling

Recurring schedule definitions are durable. A scheduler enqueues jobs; it does not itself perform domain work. Prevent overlapping jobs with explicit concurrency/resource locks, not only an in-memory `running` boolean. Search Campaigns additionally use durable cursors, fairness and query budgets instead of enqueueing the entire missing library at once.

## Live UI

SSE is the default mechanism for job/activity updates unless a later architecture review proves WebSockets materially necessary.

## Activity trace

A single acquisition should be traceable:
`Search → Candidate evaluation → Grab → Client job → Download → Post-process → Import → Subtitle → Media server refresh → Optional Tdarr`.

Every stage exposes decision evidence and actionable failure states.

## Observability

Structured logs include correlation IDs and resource IDs. Health has healthy/degraded/unhealthy states. Prometheus-compatible metrics cover jobs, campaigns, indexers/search plans, clients, imports, storage, notification delivery and API latency. Diagnostics shown in UI should link back to trace/log context without exposing secrets.
