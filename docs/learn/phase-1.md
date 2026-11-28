# Phase 1 learning notes: the core queue

## 1. The problem: why not just `LPOP` then `SET`?

Naive claim in two commands:

```
id = RPOP waiting          # command 1
HSET job:<id> status active # command 2
```

Between the two commands another client can run, and a worker can crash right after command 1. Result: a job that is in neither list but still `waiting` in its hash, or a job two workers think they own. Redis executes **one command at a time**, but not **two commands together**.

**Fix: Lua scripts.** Redis runs a whole script as a single indivisible step. No other client's command can interleave. That gives us atomic multi-step operations without locks.

Alternatives and why not:

| Option                     | Problem                                                                 |
| -------------------------- | ----------------------------------------------------------------------- |
| `MULTI/EXEC` transaction   | Cannot branch on a value read inside it (we need "if status is active") |
| `WATCH` + optimistic retry | Works, but retries under contention and is harder to reason about       |
| Distributed lock per job   | Extra round trips, lock expiry bugs, and a lock service to run          |
| **Lua script (chosen)**    | One round trip, atomic, branching allowed                               |

Rules for Lua in Redis: keep scripts short (they block the whole server), never do I/O, and declare every key you touch in `KEYS` (needed for Redis Cluster).

## 2. `scripts.ts` line by line

- `redis.call('TIME')` gives the **server** clock. Using worker clocks would let a machine with a skewed clock corrupt timestamps. One clock source = consistent ordering.
- **enqueue:** `HSET` the job, `LPUSH` the id, return the hash. All or nothing.
- **claim:** `RPOP` the oldest id, set `status=active`, `HINCRBY attempts`, `SADD active`. Returns `nil` when empty. A crash "between pop and mark" cannot happen because there is no "between".
- **finish:** first checks `HGET status == 'active'`. This is **state-machine enforcement at the only safe place**. A duplicate or late `complete()` returns `0` instead of overwriting.
- `defineCommand` registers a script; ioredis sends `EVALSHA` (just a SHA1) and falls back to `EVAL` automatically if Redis does not have it cached (e.g. after a restart).

## 3. Redis data structures chosen

| Structure       | Used for         | Why                                                             |
| --------------- | ---------------- | --------------------------------------------------------------- |
| LIST `waiting`  | Pending job ids  | `LPUSH` + `RPOP` is O(1) FIFO                                   |
| SET `active`    | Ids being worked | O(1) add/remove, cheap `SCARD` count, no ordering needed        |
| HASH `job:<id>` | The job record   | Update single fields (`status`) without rewriting the whole job |

**Hash tags** `stevedore:{default}:waiting`: in Redis Cluster only the text inside `{}` picks the slot. Putting the queue name there keeps all of one queue's keys together, which Lua scripts require. This is also why `queueNameSchema` forbids `{ } :` in names: otherwise a malicious name could build keys that collide with another queue's.

## 4. Typing the boundary (`job.ts`)

Redis hashes return only strings. `parseJob` is the single place where untrusted strings become a typed `Job`:

- `z.coerce.number()` turns `"3"` into `3`.
- `jsonString` is a Zod transform that parses payload/result JSON and reports bad JSON as a validation issue rather than an exception from the middle of the code.
- `z.infer` gives the `Job` type from the same schema, so runtime check and compile-time type never disagree.

Principle: **parse, don't validate** at the edge, then trust the types inside.

## 5. The `Queue` class (`queue.ts`)

- JS `#private` fields: truly private at runtime, not just a TypeScript hint.
- Takes a `Redis` client in the constructor (dependency injection). The API and every worker use the same class.
- `complete()`/`fail()` return `boolean`: `false` means "that job was not active", a normal outcome, not an exception.
- Errors are truncated to 1000 chars so a huge stack trace cannot bloat Redis.
- Finished jobs get `EXPIRE` (`JOB_RETENTION_SECONDS`), so Redis memory does not grow forever.

## 6. The worker (`worker.ts`)

- **Concurrency in Node:** one thread, but handlers mostly wait on I/O. `concurrency` independent async loops let N jobs be in flight at once. CPU-heavy handlers would block the event loop; they would need `worker_threads` or separate processes.
- **Polling vs blocking:** when empty we sleep `pollIntervalMs` and ask again. Simple and robust. Cost: up to one interval of latency, and idle load on Redis. Redis offers blocking pops (`BRPOP`) but they would not be atomic with our "mark active" step. We may revisit.
- **`AbortController` + `timers/promises` `setTimeout`:** `stop()` aborts the signal, which wakes sleeping loops instantly instead of waiting out the interval.
- **Graceful stop:** loops stop _claiming_ but finish the job they hold and ack it. Then `redis.quit()`. Order matters: closing Redis first would make running jobs unable to report completion.
- **Narrow interface (`WorkerQueue`):** the worker needs only `claim/complete/fail`. Unit tests pass a fake object, so they run in milliseconds with no Redis. This is the "depend on an interface, not a class" idea (interface segregation).
- **Handler registry:** a plain `Record<string, JobHandler>`. A job whose name has no handler is failed with a clear message, not silently dropped.
- Errors inside a loop are caught. A Redis blip logs and backs off; it does not kill the worker.

## 7. The API (`routes/jobs.ts`, `app.ts`)

- `POST /jobs` returns **202 Accepted**, not 201: the job is queued, not done.
- Zod parses `body` and `params` (`z.uuid()` for the id). A `ZodError` is thrown and caught by **one central `setErrorHandler`**, giving one consistent error shape.
- The error handler never returns internal messages for 5xx. A test proves a secret in an exception message does not leak.
- `z.json()` as the payload type means "any JSON value", so non-JSON-serialisable values are rejected at the edge.

## 8. Testing strategy (the test pyramid in practice)

| Level               | Files                           | Needs      | Speed | What it proves                              |
| ------------------- | ------------------------------- | ---------- | ----- | ------------------------------------------- |
| Unit                | `job`, `keys`, `worker`, routes | nothing    | ms    | Logic, validation, error paths              |
| Integration         | `queue.int.test.ts`             | real Redis | ~1s   | The Lua scripts actually behave as designed |
| End-to-end (manual) | API + 2 workers + curl          | all        | s     | The pieces work together                    |

**The key test:** 20 separate Redis connections race to claim 100 jobs. Assertions: exactly 100 claimed, 100 distinct, none lost. This is the executable proof that claim is atomic. Mocks cannot prove this; only a real Redis can.

CI starts a Redis **service container** so `npm run test:int` runs on every push.

## 9. What we measured end to end

- 500 jobs enqueued by 25 concurrent clients in 146 ms.
- Two worker processes (3 loops each) split the work 251 / 249.
- All 500 completed with `attempts == 1` (no job ran twice), in 6.5 s total (jobs sleep 50 ms each).
- SIGTERM on both workers and the API exited with code 0.

## 10. A bug we _wanted_ to confirm: crash = stuck job

We started a worker, enqueued a 5-second job, ran `kill -9` on the worker mid-job, then started a fresh worker. Eight seconds later the job was still `active` with `attempts=1`, and `/queue/stats` showed `active: 1` forever.

This is not a bug in Phase 1's scope; it is the exact problem **Phase 2** solves with a **lease** (a deadline the worker must keep renewing) and a **reaper** (a process that returns expired jobs to `waiting`).

## 11. Pitfalls we hit

- **ESLint `unbound-method`** fires on `expect(obj.mockFn)`. Fix: keep the `vi.fn()` in its own variable and assert on that.
- **`_`-prefixed params:** configured `no-unused-vars` to allow `_name` for parameters that exist only to give a mock its call signature.
- **Prettier reflowed the README table**, so a blind string replace missed. Prefer rewriting a doc section over patching tables.

## Interview questions

1. Why can't two Redis commands (`RPOP` then `HSET`) safely claim a job? What does a Lua script change?
2. What does a hash tag (`{queue}`) do in Redis Cluster, and why do Lua scripts need it?
3. Why does `finish` check `status == 'active'` inside the script rather than in TypeScript before calling it?
4. Why use Redis `TIME` instead of `Date.now()` for timestamps?
5. A worker is SIGTERMed mid-job. Walk through exactly what happens, in order. What if it gets `kill -9` instead?
6. Why is the worker coded against a `WorkerQueue` interface instead of the `Queue` class?
7. What are the downsides of polling, and what would `BRPOP` change?
8. Why return `202` rather than `200` or `201` from `POST /jobs`?

## Try it yourself

- Run API plus two workers, enqueue 100 `sleep` jobs, and watch both workers' logs split the work.
- `redis-cli MONITOR` while enqueueing: see `EVALSHA` calls instead of separate commands.
- Break atomicity on purpose: rewrite `CLAIM` as two separate `redis.call`s in application code and rerun the 20-claimer test (it should start failing, or at least stop being provable).
- Enqueue a `boom` job and a job with an unknown name; compare their `error` fields.
- `kill -9` a worker mid-job and reproduce section 10.
