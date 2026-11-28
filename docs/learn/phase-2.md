# Phase 2 learning notes: reliability

## 1. The problem Phase 1 left open

A worker that is `kill -9`ed mid-job leaves that job `active` forever. Nobody can tell "slow" from "dead". Phase 2 answers one question: **how does a queue recover work from a process that can no longer speak?**

## 2. Leases: ownership with an expiry date

A **lease** is a claim that expires unless renewed. When a worker claims a job, Redis stores a deadline (`now + LEASE_MS`). The id goes in the `active` ZSET with the deadline as its **score**.

- Worker alive: it **heartbeats** every `LEASE_MS / 3`, pushing the deadline forward.
- Worker dead: heartbeats stop, the deadline passes, and the **reaper** sees the job when it asks "which ids have a score at or before now?" (`ZRANGEBYSCORE active -inf now`).

Why renew three times per lease: two heartbeats can be lost to a network blip and the lease still survives.

The trade-off is **detection time vs false positives**. A short lease recovers fast but may reap a worker that was merely paused (long GC, CPU starvation). A long lease is safe but slow to recover. We default to 30 s and make it configurable.

## 3. The zombie worker and fencing tokens

The nasty case is not a dead worker, it is a **paused** one:

1. Worker A claims job J, then freezes for 40 s (VM pause, partition).
2. The lease expires. The reaper gives J to worker B.
3. A wakes up, finishes, and calls `complete(J)`.

Without protection, A overwrites B's work, or marks J done while B is still running it.

**Fencing token:** every claim generates a fresh UUID stored on the job hash. `heartbeat`, `complete` and `fail` pass the token they were given, and a Lua check (`OWNER_CHECK`) requires `status == 'active'` **and** a matching token. After a reap the token is deleted and B's claim writes a new one, so A's call returns `0` ("stale") and changes nothing.

The check must run **inside Redis**. Checking in TypeScript and then writing would leave a gap where B could claim in between (check-then-act race), which is the same lesson as Phase 1.

The token is a credential, so the API strips it from every response (a unit test pins this).

## 4. At-least-once vs exactly-once

Suppose a handler charges a card, then the worker dies before `complete`. The lease expires, the job reruns, the card is charged twice. No queue can fix this, because "did the side effect happen?" and "did I record that it happened?" are two separate writes across a network.

| Guarantee     | Meaning                    | Cost                                             |
| ------------- | -------------------------- | ------------------------------------------------ |
| At-most-once  | Never retried, may be lost | Lost work on every crash                         |
| At-least-once | Retried until acked        | **Duplicates possible** (what Stevedore, SQS do) |
| Exactly-once  | Impossible end to end      | Approximated with idempotent handlers            |

Practical answer: **at-least-once delivery plus idempotent handlers** (e.g. a unique key per charge). Your Payment Idempotency Gateway is the same idea from the other side.

## 5. Retries, backoff and jitter

When a handler throws, retry later, not now. A failing dependency needs breathing room.

```
ceiling = min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * 2^(attempt - 1))
delay   = ceiling / 2 + random() * ceiling / 2
```

- **Exponential:** 1 s, 2 s, 4 s, 8 s... capped so waits stay bounded.
- **Jitter:** if 1000 jobs fail at the same moment (a database restarts), pure exponential makes all 1000 retry at the same instants, each wave hammering the dependency again. This is the **thundering herd**. Randomness spreads them out.
- **Equal jitter** (half fixed, half random) keeps a guaranteed minimum wait. **Full jitter** (`0..ceiling`) spreads best but can retry almost immediately.
- `random` is a parameter, so tests are deterministic.

Retry state: the job becomes `delayed`, stored in the `delayed` ZSET scored by its due time. The same "everything due by now" query moves it back to `waiting`.

## 6. Retryable vs non-retryable

Retrying cannot fix bad input or a missing handler. Wasting 3 attempts delays the alert. A handler throws `NonRetryableError`, and the worker passes `retryable: false`, so the fail script goes straight to `dead`. Unknown job names do the same.

## 7. The dead-letter queue (DLQ)

Jobs that exhaust `maxAttempts` or fail non-retryably go to the `dead` ZSET. They never expire: a human decides.

- `GET /dead` inspects, `POST /dead/:id/replay` retries with a fresh budget (after you fix the bug), `DELETE /dead/:id` discards.
- Replay and purge `ZREM` first and return 404 when nothing was removed, so repeating the call cannot duplicate or error out. The ZSET membership is the lock.

A DLQ turns "silently lost" into "visible, countable, recoverable". It is also the natural alert source (dead count above zero).

## 8. Why every worker runs maintenance (no leader election)

The reaper and promoter are atomic scripts that `ZREM` each id **before** acting on it. If three workers sweep at once, each expired job is handled by exactly one of them (the others no longer see it).

So there is no coordinator to elect, no lock to expire, no single point of failure. As long as one worker is alive, dead workers' jobs come back. The cost is a cheap `ZRANGEBYSCORE` per worker per second.

Alternative designs and why not: a dedicated reaper service (one more thing to deploy and monitor), or Redis key expiry events (not guaranteed delivery, so jobs could be lost).

## 9. Cooperative cancellation with `AbortSignal`

JavaScript cannot kill a running async function. When a heartbeat is rejected (lease lost), the worker aborts an `AbortController`. Handlers receive `signal` and should pass it to `fetch`, timers, DB calls. The `sleep` demo handler listens for it and stops. Ignoring the signal is allowed, but then the work is wasted: its `complete` will be rejected as stale.

## 10. Testing reliability

Unit and integration tests cover the scripts, but the headline claim is "a killed worker's job is recovered", which needs a **real process kill**. `chaos.int.test.ts`:

1. Spawns a real worker as a child process with a short lease.
2. Enqueues a long job, waits until it is `active`, sends `SIGKILL`.
3. Spawns a second worker and asserts the job completes with `attempts == 2`.

**Gotcha:** the `tsx` CLI launches the real program as a child. `SIGKILL` on the wrapper orphaned the actual worker, which kept running and heartbeating, so nothing was ever "dead". Fix: spawn `node --import tsx` directly, with `TSX_TSCONFIG_PATH` pointing at the worker's tsconfig so `@stevedore/*` resolves to source.

### Mutation checks (do the tests really test?)

We broke the code on purpose and confirmed tests fail:

| Mutation                                | Result                                      |
| --------------------------------------- | ------------------------------------------- |
| Remove the token check in `OWNER_CHECK` | 2 integration tests fail (zombie accepted)  |
| Remove `ZREM` inside the reap script    | Reaper concurrency test fails (double reap) |
| Disable `reapExpired` in the worker     | Chaos test times out (job never recovered)  |

A test that cannot fail proves nothing. Mutation checks are how you find out.

## 11. What we saw on the live system

- `flaky` failed once and completed on attempt 2.
- `boom` with `maxAttempts: 2` went `delayed`, then `dead` with `attempts: 2`.
- `invalid` went `dead` after 1 attempt even though `maxAttempts` was 3.
- `kill -9` on a worker mid-`sleep`: the job stayed `active` until the lease lapsed, then a second worker logged `expired lease reaped (worker presumed dead)` and finished it at `attempts: 2`.
- Replay returned `202` then `404`; purge returned `204` then `404`.

## 12. Pitfalls we hit

- **typescript-eslint** does not yet support TypeScript 6.1+, so TypeScript is pinned at 6.0.3.
- **Strict lint rules** (`no-non-null-assertion`, `unbound-method`, `no-confusing-void-expression`) shaped how tests and handlers are written. Unused destructured vars (`const { token: _t, ...rest }`) also trip `no-unused-vars`; copy-and-`delete` is the clean alternative.
- **The fencing token leaked** through `GET /jobs/:id` while capturing real responses for `API.md`. Writing docs from real output found a security bug that unit tests did not. Fixed with `publicJob()` and a test.
- **Background processes** started in one shell call did not survive to the next, so the manual run is one script that starts, exercises and stops everything.

## Interview questions

1. What is a lease, and how does it differ from a lock?
2. Describe the zombie-worker problem. How does a fencing token stop it? Why must the check run inside Redis?
3. Why is exactly-once delivery impossible? What do real systems do instead?
4. Explain the thundering herd. How do exponential backoff and jitter each help? What is the difference between equal and full jitter?
5. Why can every worker run the reaper safely? What would break if the script did `ZREM` after acting instead of before?
6. How would you choose `LEASE_MS`? What goes wrong if it is too short? Too long?
7. Why score the `active` ZSET by lease deadline and not use a SET?
8. A handler ignores `AbortSignal`. What happens when its lease is lost?
9. When should a failure skip retries? Give two examples.
10. How would you alert on queue health using only `/queue/stats`?

## Try it yourself

- Run two workers with `LEASE_MS=3000`, `kill -9` one mid-`sleep`, and watch the other log the reap.
- Set `RETRY_BASE_DELAY_MS=5000` and watch a `boom` job sit in `delayed` (`GET /jobs/:id` shows `nextRunAt`).
- Remove the token check from `OWNER_CHECK`, run `npm run test:int`, and see which tests catch it.
- Make the worker never heartbeat (temporarily set a huge `heartbeatIntervalMs` in `apps/worker/src/index.ts`) and watch a long job get reaped while still running, then see the stale `complete` rejected.
- Read `docs/learn/phase-1.md` section 10 again and compare it with the recovery in section 11 above.
