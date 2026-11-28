# Flow

How the system runs and why each file exists. Updated after every phase.

## Current scope: Phase 2 (reliability)

Jobs are submitted over HTTP, stored in Redis, and executed by one or more worker processes. A worker holds a **lease** on each job it runs and renews it with heartbeats. If a worker dies, the lease lapses and any surviving worker's **reaper** puts the job back. Failed jobs retry with exponential backoff and land in a **dead-letter queue** when attempts run out.

For request and response formats see [API.md](API.md).

## Components

```mermaid
flowchart LR
  C[Client] -->|POST /jobs, GET /dead, replay, purge| API[apps/api]
  API -->|Queue methods| R[(Redis)]
  W1[worker 1] -->|claim / heartbeat / complete / fail| R
  W2[worker 2] -->|claim / heartbeat / complete / fail| R
  W1 -->|promoteDue / reapExpired| R
  W2 -->|promoteDue / reapExpired| R
  API -.->|readiness only| PG[(Postgres)]
```

`packages/queue-core` is the only code that knows the Redis layout. The API and the worker both use its `Queue` class.

## Job lifecycle

```mermaid
stateDiagram-v2
  [*] --> waiting: enqueue
  waiting --> active: claim (attempts + 1, new token, lease)
  active --> active: heartbeat (lease extended)
  active --> completed: complete(result)
  active --> delayed: fail, retryable, attempts left
  active --> dead: fail, attempts used up or non-retryable
  active --> waiting: reaper, lease expired, attempts left
  active --> dead: reaper, lease expired, attempts used up
  delayed --> waiting: promote (backoff elapsed)
  dead --> waiting: replay (attempts reset to 0)
  dead --> [*]: purge
  completed --> [*]: key expires after JOB_RETENTION_SECONDS
```

## Redis layout (per queue, e.g. `default`)

| Key                              | Type | Meaning                                                                |
| -------------------------------- | ---- | ---------------------------------------------------------------------- |
| `stevedore:{default}:waiting`    | LIST | Ids ready to run. `LPUSH` to add, `RPOP` to take (FIFO).               |
| `stevedore:{default}:active`     | ZSET | Ids being processed, scored by **lease deadline** (ms).                |
| `stevedore:{default}:delayed`    | ZSET | Ids waiting out a retry backoff, scored by **due time** (ms).          |
| `stevedore:{default}:dead`       | ZSET | Dead-letter queue, scored by **time of death** (ms).                   |
| `stevedore:{default}:job:<uuid>` | HASH | The job record: name, payload, status, attempts, maxAttempts, token... |

Why ZSETs: "everything whose score is at or before now" is one `ZRANGEBYSCORE`. That is exactly the question the reaper (expired leases) and the promoter (due retries) ask, and it is O(log n + k) instead of scanning every job.

The `{default}` hash tag keeps all of a queue's keys in one Redis Cluster slot, which Lua scripts require.

## Enqueue flow (POST /jobs)

1. `routes/jobs.ts` validates the body with Zod (`name`, optional `payload`, optional `maxAttempts` 1 to 20). Bad input -> 400 via the error handler in `app.ts`.
2. `Queue.enqueue` generates a UUID and calls the enqueue Lua script.
3. The script writes the job hash (with `maxAttempts`) and pushes the id on `waiting` in one atomic step, using the Redis clock for `createdAt`.
4. The API replies `202 Accepted` with the job.

## Worker flow

```mermaid
sequenceDiagram
  participant L as worker loop (x concurrency)
  participant Q as Queue
  participant R as Redis
  participant H as handler
  loop until stop()
    L->>Q: claim()
    Q->>R: Lua: RPOP waiting, status=active, attempts+1, token, ZADD active (deadline)
    alt queue empty
      R-->>L: null
      L->>L: sleep POLL_INTERVAL (wakes early on stop)
    else got a job
      R-->>L: job (with fencing token)
      L->>L: start heartbeat timer (every LEASE_MS / 3)
      L->>H: handlers[job.name](job, { signal })
      alt returns
        L->>Q: complete(job, result)
      else throws
        L->>Q: fail(job, message, { retryable })
      end
      Q->>R: Lua: only if status is active AND token matches
      L->>L: stop heartbeat timer
    end
  end
```

- Each worker process runs `WORKER_CONCURRENCY` loops plus one maintenance loop. Several processes can run at once; the claim script guarantees no job goes to two of them.
- A failing `claim` (Redis blip) is logged and retried after a pause; it does not crash the worker.

## Leases, heartbeats and fencing

- **Lease:** claiming a job sets a deadline `now + LEASE_MS` (Redis clock). The id sits in the `active` ZSET scored by that deadline.
- **Heartbeat:** while the handler runs, a timer calls the heartbeat script every `LEASE_MS / 3`, pushing the deadline forward. Two heartbeats can be lost to a network blip and the lease still holds.
- **Fencing token:** each claim generates a fresh UUID stored on the job. `heartbeat`, `complete` and `fail` all run `OWNER_CHECK` inside Lua: the job must be `active` and carry the caller's token.
- **Why the token matters:** a worker can pause (GC, network partition), lose its lease, and wake up later. Meanwhile the job was reaped and given to worker B with a new token. The zombie's late `complete` carries the old token, is rejected (`stale`), and cannot overwrite B's state.
- **Lease lost while running:** if a heartbeat is rejected, the worker aborts the handler's `AbortSignal` so cooperative handlers stop wasting work.
- The token is a worker-only credential. `routes/jobs.ts` strips it from every API response.

## Retry flow

1. Handler throws -> worker calls `fail(job, message, { retryable })`. A `NonRetryableError`, or a missing handler, sets `retryable: false`.
2. The queue computes `computeBackoffMs(attempts)`: `ceiling = min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2^(attempt-1))`, then a random value in `ceiling/2 .. ceiling` (equal jitter, so a herd of failures does not retry in lockstep).
3. The fail script, atomically: if not retryable or `attempts >= maxAttempts` -> `dead` (ZADD dead). Otherwise -> `delayed` with `nextRunAt` (ZADD delayed).
4. Every worker's maintenance loop calls `promoteDue`: due ids move `delayed -> waiting`.

## Reaper and maintenance flow

Every `MAINTENANCE_INTERVAL_MS` each worker runs two atomic scripts:

- **promote:** `ZRANGEBYSCORE delayed -inf now`, then for each: `ZREM`, set `waiting`, `LPUSH`.
- **reap:** `ZRANGEBYSCORE active -inf now` (expired leases), then for each: `ZREM` (inside the script), clear token, set the error to `lease expired: worker presumed dead`, and either `RPUSH` back to `waiting` (front of the line, since it is older work) or move to `dead` if attempts are used up.

Because each script does its `ZREM` before acting, concurrent sweepers never handle the same job twice. That is why **every worker can run maintenance with no leader election**: there is no single point of failure, and recovery happens as long as one worker is alive.

## Dead-letter queue flow

- `GET /dead?limit=` -> newest first, from the `dead` ZSET.
- `POST /dead/:id/replay` -> script: `ZREM dead`, set `waiting`, reset attempts to 0, clear error and timestamps, `LPUSH waiting`. Returns 404 if the job is not in the DLQ, so replaying twice cannot duplicate it.
- `DELETE /dead/:id` -> script: `ZREM dead` then `DEL` the hash. 404 if not dead.
- Dead jobs have no expiry: they wait for a human decision.

## Shutdown flow

SIGTERM/SIGINT -> `installGracefulShutdown` -> force-exit timer -> `close()`:

- **API:** `app.close()` (drain requests) -> close Redis and Postgres.
- **Worker:** `worker.stop()` (stop claiming and maintenance, wait for running jobs to finish and be acked, heartbeats keep running meanwhile) -> close Redis. Redis must close last, because running jobs still need it to acknowledge.

## File responsibilities

| File                                 | Why it exists                                                                              |
| ------------------------------------ | ------------------------------------------------------------------------------------------ |
| `packages/queue-core/src/scripts.ts` | Atomicity. Multi-step queue changes run inside Redis as one indivisible step.              |
| `packages/queue-core/src/queue.ts`   | Typed API over the scripts, so callers never touch raw Redis or Lua.                       |
| `packages/queue-core/src/backoff.ts` | Pure, deterministic-in-tests retry delay function (exponential + equal jitter).            |
| `packages/queue-core/src/options.ts` | Maps validated config to `Queue` options in one place for API and worker.                  |
| `packages/queue-core/src/job.ts`     | The boundary where untrusted Redis strings become a validated, typed `Job`.                |
| `packages/queue-core/src/keys.ts`    | One place that defines key names and rejects unsafe queue names.                           |
| `packages/shared/src/shutdown.ts`    | The same tested shutdown logic in every process.                                           |
| `apps/worker/src/worker.ts`          | Concurrency, heartbeats, lease-loss cancellation and the maintenance loop.                 |
| `apps/worker/src/errors.ts`          | `NonRetryableError`: lets a handler say "do not retry this".                               |
| `apps/worker/src/handlers.ts`        | Where application code plugs in; demo handlers cover every outcome.                        |
| `apps/worker/src/chaos.int.test.ts`  | Spawns real worker processes and `kill -9`s them to prove crash recovery.                  |
| `apps/api/src/app.ts`                | Builds the app and owns the error contract (400 for bad input, generic 500 for internals). |
| `apps/api/src/routes/jobs.ts`        | HTTP surface: jobs, stats and the dead-letter queue. Hides the fencing token.              |

## Delivery guarantee

**At-least-once.** A crash after a handler's side effect but before `complete` means the job runs again. Exactly-once delivery is impossible across a network; the fix is idempotent handlers (Phase 3 adds idempotency keys on enqueue to cover duplicate submissions).

## Known gaps (closed in later phases)

- No delay on submit, priorities, per-queue concurrency or enqueue idempotency keys (Phase 3).
- Job data lives only in Redis and completed jobs expire (Phase 4: Postgres history).
- No metrics or tracing (Phase 5).
- No authentication (Phase 7).
- Unknown routes use Fastify's default error shape instead of `{ error, message }`.
