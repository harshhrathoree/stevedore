# API reference and manual test guide

Every response below was captured from the running system, not written by hand. IDs and timestamps will differ on your machine.

Base URL: `http://localhost:3000` (change with `PORT` in `.env`).

## Setup

```bash
docker compose up -d      # Redis + Postgres
npm run dev:api           # terminal 1
npm run dev:worker        # terminal 2 (needed for jobs to leave "waiting")
```

Handy shell helpers used in the examples:

```bash
BASE=http://localhost:3000
H='content-type: application/json'
```

Add `-i` to any `curl` to see the status line and headers.

## Endpoint summary

| Method | Path               | Success | Purpose                              |
| ------ | ------------------ | ------- | ------------------------------------ |
| POST   | `/jobs`            | `202`   | Submit a job                         |
| GET    | `/jobs/:id`        | `200`   | Read a job's current state           |
| GET    | `/queue/stats`     | `200`   | Count waiting, active, delayed, dead |
| GET    | `/dead`            | `200`   | List the dead-letter queue           |
| POST   | `/dead/:id/replay` | `202`   | Move a dead job back to waiting      |
| DELETE | `/dead/:id`        | `204`   | Permanently remove a dead job        |
| GET    | `/health/live`     | `200`   | Is the process alive?                |
| GET    | `/health/ready`    | `200`   | Can it reach Redis/Postgres?         |

## Error format

Every error from our code has this shape:

```json
{ "error": "<code>", "message": "<human readable>" }
```

| `error`            | Status | When                                               |
| ------------------ | ------ | -------------------------------------------------- |
| `validation_error` | `400`  | Body or params fail validation (adds `issues`)     |
| `bad_request`      | `400`  | Malformed JSON                                     |
| `bad_request`      | `413`  | Body larger than 1 MiB                             |
| `not_found`        | `404`  | Job id does not exist, has expired, or is not dead |
| `internal_error`   | `500`  | Unexpected server error (details are never leaked) |

Unknown routes use Fastify's default format instead (see "Unknown route" below).

---

## Health

### `GET /health/live`

Liveness: the process is running. Checks nothing external.

```bash
curl -i $BASE/health/live
```

```
HTTP/1.1 200 OK
{"status":"ok"}
```

### `GET /health/ready`

Readiness: Redis and Postgres both answer.

```bash
curl -i $BASE/health/ready
```

Healthy, `200`:

```json
{ "status": "ready", "checks": { "redis": true, "postgres": true } }
```

To see the unhealthy case, run `docker compose stop redis`, then call it again. Expect `503`:

```json
{ "status": "degraded", "checks": { "redis": false, "postgres": true } }
```

Restore with `docker compose start redis`.

---

## Jobs

### Job object

| Field            | Type     | Present when          | Notes                                                      |
| ---------------- | -------- | --------------------- | ---------------------------------------------------------- |
| `id`             | string   | always                | UUID                                                       |
| `queue`          | string   | always                | Queue name (`default`)                                     |
| `name`           | string   | always                | Selects the worker handler                                 |
| `payload`        | any JSON | always                | `{}` if none was sent                                      |
| `status`         | string   | always                | `waiting`, `active`, `delayed`, `completed`, `dead`        |
| `attempts`       | number   | always                | Times a worker has claimed it                              |
| `maxAttempts`    | number   | always                | Total tries allowed before the job goes to the DLQ         |
| `createdAt`      | number   | always                | Unix ms, from the Redis clock                              |
| `startedAt`      | number   | once claimed          | Unix ms of the latest claim                                |
| `leaseExpiresAt` | number   | `active`              | Unix ms. If no heartbeat arrives by then the job is reaped |
| `nextRunAt`      | number   | `delayed`             | Unix ms when the retry becomes eligible                    |
| `finishedAt`     | number   | `completed` or `dead` | Unix ms                                                    |
| `result`         | any JSON | `completed`           | Whatever the handler returned                              |
| `error`          | string   | `delayed` or `dead`   | Latest failure message (max 1000 chars)                    |

The internal fencing `token` is never returned by the API.

Status lifecycle:

```
waiting -> active -> completed
              |
              +-> delayed -> (backoff elapses) -> waiting
              |
              +-> dead   (attempts exhausted, or a non-retryable error)
dead -> waiting          (POST /dead/:id/replay)
active -> waiting/dead   (worker died: lease expired, reaper acts)
```

### Built-in demo handlers

The worker ships five handlers (`apps/worker/src/handlers.ts`). The job `name` picks one.

| `name`    | Payload                                    | Outcome                                                                |
| --------- | ------------------------------------------ | ---------------------------------------------------------------------- |
| `echo`    | any                                        | Completes with `{"echoed": <payload>}`                                 |
| `sleep`   | `{"ms": number}` (max 300000, default 100) | Waits, then completes with `{"sleptMs": ms}`                           |
| `boom`    | ignored                                    | Always throws (retryable): retries with backoff, then `dead`           |
| `flaky`   | ignored                                    | Fails on attempt 1, succeeds on attempt 2: `{"succeededOnAttempt": 2}` |
| `invalid` | ignored                                    | Throws a non-retryable error: goes `dead` after 1 attempt              |
| other     | ignored                                    | No handler: treated as non-retryable, `dead` after 1 attempt           |

### `POST /jobs`

Submit a job. Returns `202 Accepted`: it is queued, not yet done.

| Body field    | Type     | Required | Rules                                                    |
| ------------- | -------- | -------- | -------------------------------------------------------- |
| `name`        | string   | yes      | 1 to 100 characters                                      |
| `payload`     | any JSON | no       | Defaults to `{}`                                         |
| `maxAttempts` | integer  | no       | 1 to 20. Defaults to `JOB_MAX_ATTEMPTS` (3). Total tries |

```bash
curl -i -X POST $BASE/jobs -H "$H" \
  -d '{"name":"echo","payload":{"hello":"world"}}'
```

```
HTTP/1.1 202 Accepted
```

```json
{
  "id": "8e84b72c-0fed-4ad6-80a0-cadc8f99846d",
  "queue": "default",
  "name": "echo",
  "payload": { "hello": "world" },
  "status": "waiting",
  "attempts": 0,
  "maxAttempts": 3,
  "createdAt": 1795869318408
}
```

With a custom retry budget:

```bash
curl -sS -X POST $BASE/jobs -H "$H" -d '{"name":"boom","maxAttempts":2}'
```

```json
{
  "id": "f1510bb8-52ec-4070-bb85-f5671958b14c",
  "queue": "default",
  "name": "boom",
  "payload": {},
  "status": "waiting",
  "attempts": 0,
  "maxAttempts": 2,
  "createdAt": 1795874586359
}
```

Save the id for the next calls:

```bash
ID=$(curl -s -X POST $BASE/jobs -H "$H" -d '{"name":"echo","payload":{"n":1}}' \
  | python3 -c "import sys,json;print(json.load(sys.stdin)['id'])")
```

#### Errors

Missing `name`, `400`:

```bash
curl -i -X POST $BASE/jobs -H "$H" -d '{}'
```

```json
{
  "error": "validation_error",
  "message": "request validation failed",
  "issues": [{ "path": "name", "message": "Invalid input: expected string, received undefined" }]
}
```

`maxAttempts` out of range, `400`:

```bash
curl -sS -X POST $BASE/jobs -H "$H" -d '{"name":"x","maxAttempts":0}'
```

```json
{
  "error": "validation_error",
  "message": "request validation failed",
  "issues": [{ "path": "maxAttempts", "message": "Too small: expected number to be >=1" }]
}
```

Malformed JSON, `400`:

```bash
curl -i -X POST $BASE/jobs -H "$H" -d '{nope'
```

```json
{
  "error": "bad_request",
  "message": "Body is not valid JSON but content-type is set to 'application/json'"
}
```

Body over 1 MiB, `413`:

```bash
python3 -c "print('{\"name\":\"x\",\"payload\":\"' + 'a'*1100000 + '\"}')" > /tmp/big.json
curl -i -X POST $BASE/jobs -H "$H" --data-binary @/tmp/big.json
```

```json
{ "error": "bad_request", "message": "Request body is too large" }
```

### `GET /jobs/:id`

Read a job's current state. `:id` must be a UUID.

```bash
curl -s $BASE/jobs/$ID
```

The response depends on how far the job has progressed. With a worker running, these are the shapes you will see.

**Completed** (`echo`):

```json
{
  "id": "13288266-c543-4fa0-8e3d-2790e9bb9c6f",
  "queue": "default",
  "name": "echo",
  "payload": { "hello": "world" },
  "status": "completed",
  "attempts": 1,
  "createdAt": 1795869338981,
  "startedAt": 1795869339078,
  "finishedAt": 1795869339080,
  "result": { "echoed": { "hello": "world" } }
}
```

**Dead after retries** (`boom` with `maxAttempts: 2`; both attempts failed):

```json
{
  "id": "f1510bb8-52ec-4070-bb85-f5671958b14c",
  "queue": "default",
  "name": "boom",
  "payload": {},
  "status": "dead",
  "attempts": 2,
  "maxAttempts": 2,
  "createdAt": 1795874586359,
  "startedAt": 1795874587452,
  "finishedAt": 1795874587458,
  "error": "boom: this handler always fails"
}
```

**Dead on the first attempt** (`invalid`: non-retryable, so `attempts` is 1 even though `maxAttempts` is 3):

```json
{
  "id": "f97b23de-25e8-45c4-9a09-27515cdcdb7e",
  "queue": "default",
  "name": "invalid",
  "payload": {},
  "status": "dead",
  "attempts": 1,
  "maxAttempts": 3,
  "createdAt": 1795874586536,
  "startedAt": 1795874586688,
  "finishedAt": 1795874586692,
  "error": "invalid: bad input, retrying cannot help"
}
```

**Dead, no handler** (`{"name":"nope","maxAttempts":1}`):

```json
{
  "id": "2c2f50c5-8e29-4c1f-ab2b-343dc777e39d",
  "queue": "default",
  "name": "nope",
  "payload": {},
  "status": "dead",
  "attempts": 1,
  "maxAttempts": 1,
  "createdAt": 1795874586579,
  "startedAt": 1795874586688,
  "finishedAt": 1795874586691,
  "error": "no handler registered for \"nope\""
}
```

**Healed by a retry** (`flaky` fails once, then completes on attempt 2):

```json
{
  "id": "ecfdb563-df44-490c-9e72-4f549f31c7a6",
  "queue": "default",
  "name": "flaky",
  "payload": {},
  "status": "completed",
  "attempts": 2,
  "maxAttempts": 3,
  "createdAt": 1795874586488,
  "startedAt": 1795874587453,
  "finishedAt": 1795874587458,
  "result": { "succeededOnAttempt": 2 }
}
```

**Delayed** (failed once, waiting out its backoff; the `error` is the last failure and `nextRunAt` is when it retries):

```json
{
  "id": "7bb88a00-0065-46c6-a5c1-09b524600937",
  "queue": "default",
  "name": "boom",
  "payload": {},
  "status": "delayed",
  "attempts": 1,
  "maxAttempts": 3,
  "createdAt": 1795874613342,
  "startedAt": 1795874613528,
  "nextRunAt": 1795874618884,
  "error": "boom: this handler always fails"
}
```

**Active** (`sleep` still running; `leaseExpiresAt` is when the lease lapses unless the worker heartbeats):

```json
{
  "id": "4f52e95b-c011-4973-8ccf-7f372ffa03ff",
  "queue": "default",
  "name": "sleep",
  "payload": { "ms": 4000 },
  "status": "active",
  "attempts": 1,
  "maxAttempts": 3,
  "createdAt": 1795874613391,
  "startedAt": 1795874613528,
  "leaseExpiresAt": 1795874643528
}
```

**Waiting**: same as the `POST /jobs` response. You only see it if no worker is running.

#### Errors

Unknown id, `404`:

```bash
curl -i $BASE/jobs/3f0c1c1e-8f0e-4c5e-9d3a-0d5b3f6c7a10
```

```json
{ "error": "not_found", "message": "job not found" }
```

Finished jobs expire after `JOB_RETENTION_SECONDS` (default 3600), after which this also returns `404`.

Not a UUID, `400`:

```bash
curl -i $BASE/jobs/abc
```

```json
{
  "error": "validation_error",
  "message": "request validation failed",
  "issues": [{ "path": "id", "message": "Invalid UUID" }]
}
```

### `GET /queue/stats`

Counts for the configured queue (`WORKER_QUEUE`, default `default`).

| Field     | Meaning                                         |
| --------- | ----------------------------------------------- |
| `waiting` | Ready to be claimed                             |
| `active`  | Claimed by a worker (leased)                    |
| `delayed` | Failed, waiting for the retry backoff to elapse |
| `dead`    | In the dead-letter queue                        |

```bash
curl -s $BASE/queue/stats
```

Idle:

```json
{ "queue": "default", "waiting": 0, "active": 0, "delayed": 0, "dead": 0 }
```

One job running and one backing off:

```json
{ "queue": "default", "waiting": 0, "active": 1, "delayed": 1, "dead": 0 }
```

Completed jobs are not counted here. Read them with `GET /jobs/:id`.

---

## Dead-letter queue

Jobs land here when they exhaust `maxAttempts` or throw a non-retryable error. They stay until replayed or purged.

### `GET /dead`

Newest first. Query: `limit` (1 to 200, default 50).

```bash
curl -sS $BASE/dead
```

```json
{
  "count": 3,
  "jobs": [
    {
      "id": "f1510bb8-52ec-4070-bb85-f5671958b14c",
      "queue": "default",
      "name": "boom",
      "payload": {},
      "status": "dead",
      "attempts": 2,
      "maxAttempts": 2,
      "createdAt": 1795874586359,
      "startedAt": 1795874587452,
      "finishedAt": 1795874587458,
      "error": "boom: this handler always fails"
    }
  ]
}
```

(The real response listed all 3 dead jobs, shortened here to one.)

`limit=0`, `400`:

```json
{
  "error": "validation_error",
  "message": "request validation failed",
  "issues": [{ "path": "limit", "message": "Too small: expected number to be >=1" }]
}
```

### `POST /dead/:id/replay`

Moves the job back to `waiting` with a fresh attempt budget so a worker picks it up again.

```bash
curl -i -X POST $BASE/dead/$ID/replay
```

```
HTTP/1.1 202 Accepted
```

```json
{ "id": "f97b23de-25e8-45c4-9a09-27515cdcdb7e", "status": "waiting" }
```

Calling it again, or on a job that is not dead, `404`:

```json
{ "error": "not_found", "message": "job is not in the dead-letter queue" }
```

A non-UUID id returns `400 validation_error` (`issues[0].path` is `id`).

### `DELETE /dead/:id`

Permanently removes a dead job.

```bash
curl -i -X DELETE $BASE/dead/$ID
```

```
HTTP/1.1 204 No Content
```

A second call returns `404` with the same `not_found` body as replay.

---

## Unknown route

```bash
curl -i $BASE/nope
```

```
HTTP/1.1 404 Not Found
```

```json
{ "message": "Route GET:/nope not found", "error": "Not Found", "statusCode": 404 }
```

This is Fastify's built-in format, so it differs from our `{ error, message }` shape.

---

## Manual test checklist

Run these in order with the API and one worker running. Tick each when the response matches.

| #   | Step                                                               | Expected                                                            |
| --- | ------------------------------------------------------------------ | ------------------------------------------------------------------- |
| 1   | `GET /health/live`                                                 | `200`, `{"status":"ok"}`                                            |
| 2   | `GET /health/ready`                                                | `200`, both checks `true`                                           |
| 3   | `GET /queue/stats`                                                 | `200`, `waiting` 0, `active` 0                                      |
| 4   | `POST /jobs` with `echo` and a payload                             | `202`, `status: "waiting"`, `attempts: 0`                           |
| 5   | `GET /jobs/$ID` one second later                                   | `completed`, `attempts: 1`, `result.echoed` equals your payload     |
| 6   | `POST /jobs` `{"name":"boom","maxAttempts":2}`, wait 5 s, `GET` it | `dead`, `attempts: 2`, `error` is `boom: this handler always fails` |
| 7   | `POST /jobs` with an unknown name, then `GET` it                   | `dead`, `attempts: 1`, `error` mentions `no handler registered`     |
| 8   | `POST /jobs` with `sleep` `{"ms":3000}`, `GET` it immediately      | `active`, no `finishedAt`                                           |
| 9   | `GET /queue/stats` during step 8                                   | `active: 1`                                                         |
| 10  | `GET` the step 8 job again after 4 seconds                         | `completed`, `result.sleptMs` is `3000`                             |
| 11  | `POST /jobs` with `{}`                                             | `400`, `validation_error`, `issues[0].path` is `name`               |
| 12  | `POST /jobs` with `{nope`                                          | `400`, `bad_request`                                                |
| 13  | `GET /jobs/abc`                                                    | `400`, `validation_error`                                           |
| 14  | `GET /jobs/3f0c1c1e-8f0e-4c5e-9d3a-0d5b3f6c7a10`                   | `404`, `not_found`                                                  |
| 15  | Stop the worker, `POST /jobs` x3, then `GET /queue/stats`          | `waiting: 3`. Restart the worker and it drains to `0`               |
| 16  | `docker compose stop redis`, `GET /health/ready`                   | `503`, `redis: false`. Also `GET /health/live` is still `200`       |
| 17  | `docker compose start redis`, `GET /health/ready`                  | `200` again                                                         |
| 18  | `POST /jobs` with `flaky`, wait 3 s, `GET` it                      | `completed`, `attempts: 2`, `result.succeededOnAttempt` is `2`      |
| 19  | `POST /jobs` with `invalid`, `GET` it                              | `dead` after 1 attempt, despite `maxAttempts` 3                     |
| 20  | `GET /dead`                                                        | Lists the dead jobs from steps 6, 7, 19                             |
| 21  | `POST /dead/$ID/replay` twice                                      | `202`, then `404`                                                   |
| 22  | `DELETE /dead/$ID` twice                                           | `204`, then `404`                                                   |
| 23  | `GET /jobs/$ID` on an `active` job                                 | Response has `leaseExpiresAt` and no `token`                        |

### Parallelism check

Proves that several workers share the queue and that concurrency is capped.

**Before you start**, make sure all three are true, otherwise you will see empty output:

1. `docker compose ps` shows redis and postgres as `healthy`.
2. The API is running (`npm run dev:api`) and `curl -i $BASE/health/live` returns `200`.
3. Two workers are running, one per terminal (`npm run dev:worker`).

Set the variables **in the same terminal you run the loop in** (they do not carry over between terminals):

```bash
BASE=http://localhost:3000
H='content-type: application/json'
```

Use long jobs (3 seconds) so you can watch them. Jobs of 200 ms finish before you can look.

```bash
for i in $(seq 1 20); do
  curl -sS -o /dev/null -X POST $BASE/jobs -H "$H" -d '{"name":"sleep","payload":{"ms":3000}}'
done
curl -sS $BASE/queue/stats
sleep 2; curl -sS $BASE/queue/stats
sleep 3; curl -sS $BASE/queue/stats
sleep 3; curl -sS $BASE/queue/stats
```

`-sS` hides the progress bar but still prints errors, so "connection refused" is visible instead of a blank line.

Expected, measured with 2 workers at `WORKER_CONCURRENCY=5`:

| Time | Output                     | Why                                                |
| ---- | -------------------------- | -------------------------------------------------- |
| 0 s  | `"waiting":10,"active":10` | 2 workers x 5 loops = 10 jobs run at once, 10 wait |
| 2 s  | `"waiting":10,"active":10` | First 10 jobs are still sleeping                   |
| 5 s  | `"waiting":0,"active":10`  | First batch done, second batch of 10 now running   |
| 8 s  | `"waiting":0,"active":0`   | All 20 done                                        |

Timings can shift by a second. What must hold: `active` never exceeds 10, and it ends at `0`/`0`.

Then count completions: every `job completed` line in the two worker terminals. Together they must total exactly 20, with no job logged twice, because the claim script is atomic. (My run: 10 and 10.)

**If the output is blank**, the call failed. Run `curl -sS $BASE/queue/stats` and read the error:

| Error                                | Cause                                         |
| ------------------------------------ | --------------------------------------------- |
| `curl: (7) Failed to connect`        | API not running, or wrong port                |
| `curl: (3) URL rejected` / no output | `$BASE` is empty in this terminal             |
| `{"waiting":0,"active":0}` instantly | Jobs already finished, or no jobs were posted |

## Crash recovery check (`kill -9`)

Proves a job survives its worker dying. Use a short lease so you do not wait 30 s:

```bash
LEASE_MS=3000 npm run dev:worker     # terminal 2
```

1. `curl -sS -X POST $BASE/jobs -H "$H" -d '{"name":"sleep","payload":{"ms":8000}}'` and save the id.
2. After a second, `kill -9` the worker's node process (find it with `pgrep -fl "node.*worker"`).
3. `GET /jobs/$ID`: still `active`, `attempts: 1`. Nobody is working on it.
4. Start a worker again (`LEASE_MS=3000 npm run dev:worker`). Within about 3 s its maintenance loop logs `expired lease reaped (worker presumed dead)` with outcome `requeued`.
5. The job is claimed again and logs `job completed` with `attempts: 2`. `GET /jobs/$ID` shows `completed`, `attempts: 2`, and `/queue/stats` returns to all zeros.

This is at-least-once delivery: the work ran twice from the handler's point of view, so handlers should be idempotent.

## Known gaps

- Unknown routes return Fastify's default error shape, not `{ error, message }`.
- Jobs cannot be delayed or prioritised on submit, and there is no enqueue idempotency key yet (Phase 3).
- Job history is only kept in Redis, with expiry (Phase 4).
- No authentication (Phase 7).

## Keeping this file honest

This file documents Phase 2. Each later phase that changes an endpoint or response shape must update it in the same pull request.
