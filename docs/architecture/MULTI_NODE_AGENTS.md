# Multi-node / remote agent architecture (deferred design)

Status: **design note, not implemented** (master TODO 362). Mediarr runs as one server process with one
database. This note records how remote agents would fit the existing safety cores, so that later work
extends them instead of building a second control plane.

## Why it is deferred

The target deployment is a single Unraid host where downloads, libraries and the database share one
filesystem. Every destructive guarantee (containment, ownership evidence, the file operation journal)
is currently proven against paths the server itself can see. A remote agent breaks that assumption, so it
is only worth the complexity once there is a concrete second host (a seedbox, a transcode box, a NAS that
does not run Mediarr).

## Shape

- **One control plane.** The server keeps the database, policy, EffectBroker and the durable job
  engine. Agents never hold database credentials and never decide policy.
- **Agents are workers with a narrow capability set.** An agent registers with a scoped token
  (`agent:<name>`, issued like the compat tokens) and declares what it can do: `probe`, `hash`,
  `copy`, `move-within-root`, `transcode`. It only ever executes work leased to it.
- **Leases, not pushes.** The job engine already claims work with a lease, heartbeats and an execution
  fence (`packages/jobs/src/engine.ts`). An agent would claim over HTTPS a job whose type it declared,
  heartbeat it and report a result. A stale agent cannot extend a newer lease (the fence is by lease
  id), so a partitioned agent's late result is rejected, as for local workers today.
- **Roots are per node.** Each agent publishes its library/download roots. The server maps them with the
  same `RemotePathMapper` it uses for download clients, so containment checks stay server-owned:
  an agent path is accepted only when it resolves inside a root registered for that agent.
- **Effects stay brokered.** A job that changes files is authorized by the EffectBroker on the server
  before it is leased; the agent receives a capability-bound, single-job instruction (source, target,
  expected size/hash) rather than a general "move this" API. Observe/deny-all mode therefore still
  stops every remote mutation because nothing is leased.
- **Journal on the server.** File operations are written to the File Operation Journal before the lease
  is handed out and settled from the agent's report, so a crash on either side leaves a recoverable
  journal entry, never an unexplained file move.
- **Resource governance per node.** ResourceGovernor workloads gain a `node` dimension, so a busy
  transcode box does not starve hashing on the main host and Unraid parity pressure only defers work on
  the node that reports it.

## What an agent must never do

- delete or replace files without the server-issued, ownership-checked instruction for that exact file;
- read or forward secrets other than its own token;
- talk to indexers, download clients or metadata providers directly (those stay behind SafeHttpClient and
  the provider governor on the server).

## Before building it

1. A real second-host use case and its exact roots.
2. Agent token scope and rotation in the token service.
3. Lease-over-HTTP endpoint with the existing fence semantics, plus fault injection (partition, duplicate
   report, clock skew).
4. Containment and journal acceptance with a fixture agent on a disposable root.
