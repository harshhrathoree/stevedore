# Flow

How the system runs and why each file exists. Updated after every phase.

## Current scope: Phase 1 (core queue)

Jobs can be submitted over HTTP, are stored in Redis, and are claimed and executed by one or more worker processes. A job moves `waiting -> active -> completed | failed`. There are no retries and no crash recovery yet (Phase 2).

For request and response formats see [API.md](API.md).

## Components

```mermaid
flowchart LR
  C[Client] -->|POST /jobs| API[apps/api]
  API -->|Queue.enqueue| R[(Redis)]
  W1[worker 1] -->|Queue.claim / complete / fail| R
  W2[worker 2] -->|Queue.claim / complete / fail| R
  C -->|GET /jobs/:id| API
  API -->|Queue.getJob| R
  API -.->|readiness only| PG[(Postgres)]
```

`packages/queue-core` is the only code that knows the Redis layout. The API and the worker both use its `Queue` class.

## Job lifecycle

```mermaid
stateDiagram-v2
  [*] --> waiting: enqueue
  waiting --> active: claim (attempts + 1)
  active --> completed: complete(result)
  active --> failed: fail(error)
  completed --> [*]: key expires after JOB_RETENTION_SECONDS
  failed --> [*]: key expires after JOB_RETENTION_SECONDS
```

## Redis layout (per queue, e.g. `default`)

| Key                              | Type | Meaning                                                        |
| -------------------------------- | ---- | -------------------------------------------------------------- |
| `stevedore:{default}:waiting`    | LIST | Ids waiting to run. `LPUSH` to add, `RPOP` to take (FIFO).     |
| `stevedore:{default}:active`     | SET  | Ids currently being processed.                                 |
| `stevedore:{default}:job:<uuid>` | HASH | The job record: name, payload, status, attempts, timestamps... |

The `{default}` hash tag keeps all of a queue's keys in one Redis Cluster slot, which Lua scripts require.

## Enqueue flow (POST /jobs)

1. `routes/jobs.ts` validates the body with Zod (`name`, optional `payload`). Bad input -> 400 via the error handler in `app.ts`.
2. `Queue.enqueue` generates a UUID and calls the `stevedoreEnqueue` Lua script.
3. The script writes the job hash and pushes the id on `waiting` in one atomic step, using the Redis clock for `createdAt`.
4. The API replies `202 Accepted` with the job (queued, not processed).

## Worker flow

```mermaid
sequenceDiagram
  participant L as worker loop (x concurrency)
  participant Q as Queue
  participant R as Redis
  participant H as handler
  loop until stop()
    L->>Q: claim()
    Q->>R: Lua: RPOP waiting, status=active, attempts+1, SADD active
    alt queue empty
      R-->>L: null
      L->>L: sleep POLL_INTERVAL (wakes early on stop)
    else got a job
      R-->>L: job
      L->>H: handlers[job.name](job)
      alt returns
        L->>Q: complete(id, result)
      else throws / no handler
        L->>Q: fail(id, message)
      end
      Q->>R: Lua: only if status is active -> finish + EXPIRE
    end
  end
```

- Each worker process runs `WORKER_CONCURRENCY` loops. Several processes can run at once; the claim script guarantees no job goes to two of them.
- A failing `claim` (Redis blip) is logged and retried after a pause; it does not crash the worker.

## Shutdown flow

SIGTERM/SIGINT -> `installGracefulShutdown` -> force-exit timer -> `close()`:

- **API:** `app.close()` (drain requests) -> close Redis and Postgres.
- **Worker:** `worker.stop()` (stop claiming, wait for running jobs to finish and be acked) -> close Redis. Redis must close last, because running jobs still need it to acknowledge.

## File responsibilities

| File                                 | Why it exists                                                                              |
| ------------------------------------ | ------------------------------------------------------------------------------------------ |
| `packages/queue-core/src/scripts.ts` | Atomicity. Multi-step queue changes run inside Redis as one indivisible step.              |
| `packages/queue-core/src/queue.ts`   | Typed API over the scripts, so callers never touch raw Redis or Lua.                       |
| `packages/queue-core/src/job.ts`     | The boundary where untrusted Redis strings become a validated, typed `Job`.                |
| `packages/queue-core/src/keys.ts`    | One place that defines key names and rejects unsafe queue names.                           |
| `packages/shared/src/shutdown.ts`    | The same tested shutdown logic in every process.                                           |
| `apps/worker/src/worker.ts`          | Concurrency control and the claim/handle/ack loop, testable with a fake queue.             |
| `apps/worker/src/handlers.ts`        | Where application code plugs in.                                                           |
| `apps/api/src/app.ts`                | Builds the app and owns the error contract (400 for bad input, generic 500 for internals). |
| `apps/api/src/routes/jobs.ts`        | HTTP surface for the queue.                                                                |

## Known gaps (closed in later phases)

- Worker killed mid-job: the job stays `active` forever (Phase 2: leases + reaper).
- A handler that throws is `failed` immediately, with no retry (Phase 2: retries + DLQ).
- No delay, priority or idempotency keys (Phase 3).
- Job data lives only in Redis and expires (Phase 4: Postgres history).
