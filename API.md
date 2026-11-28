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

| Method | Path            | Success | Purpose                       |
| ------ | --------------- | ------- | ----------------------------- |
| POST   | `/jobs`         | `202`   | Submit a job                  |
| GET    | `/jobs/:id`     | `200`   | Read a job's current state    |
| GET    | `/queue/stats`  | `200`   | Count waiting and active jobs |
| GET    | `/health/live`  | `200`   | Is the process alive?         |
| GET    | `/health/ready` | `200`   | Can it reach Redis/Postgres?  |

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
| `not_found`        | `404`  | Job id does not exist or has expired               |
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

| Field        | Type     | Present when        | Notes                                      |
| ------------ | -------- | ------------------- | ------------------------------------------ |
| `id`         | string   | always              | UUID                                       |
| `queue`      | string   | always              | Queue name (`default`)                     |
| `name`       | string   | always              | Selects the worker handler                 |
| `payload`    | any JSON | always              | `{}` if none was sent                      |
| `status`     | string   | always              | `waiting`, `active`, `completed`, `failed` |
| `attempts`   | number   | always              | Times a worker has claimed it              |
| `createdAt`  | number   | always              | Unix ms, from the Redis clock              |
| `startedAt`  | number   | once claimed        | Unix ms                                    |
| `finishedAt` | number   | completed or failed | Unix ms                                    |
| `result`     | any JSON | completed           | Whatever the handler returned              |
| `error`      | string   | failed              | Handler error message (max 1000 chars)     |

### Built-in demo handlers

The worker ships three handlers (`apps/worker/src/handlers.ts`). The job `name` picks one.

| `name`  | Payload                                   | Outcome                                         |
| ------- | ----------------------------------------- | ----------------------------------------------- |
| `echo`  | any                                       | Completes with `{"echoed": <payload>}`          |
| `sleep` | `{"ms": number}` (max 30000, default 100) | Waits, then completes with `{"sleptMs": ms}`    |
| `boom`  | ignored                                   | Always fails: `boom: this handler always fails` |
| other   | ignored                                   | Fails: `no handler registered for "<name>"`     |

### `POST /jobs`

Submit a job. Returns `202 Accepted`: it is queued, not yet done.

| Body field | Type     | Required | Rules               |
| ---------- | -------- | -------- | ------------------- |
| `name`     | string   | yes      | 1 to 100 characters |
| `payload`  | any JSON | no       | Defaults to `{}`    |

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
  "createdAt": 1795869318408
}
```

Without a `payload`, it defaults to `{}`:

```bash
curl -s -X POST $BASE/jobs -H "$H" -d '{"name":"echo"}'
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

**Failed** (handler threw, using `{"name":"boom"}`):

```json
{
  "id": "6a8f7692-bcc0-4322-a815-76ad68bacb86",
  "queue": "default",
  "name": "boom",
  "payload": {},
  "status": "failed",
  "attempts": 1,
  "createdAt": 1795869339049,
  "startedAt": 1795869339079,
  "finishedAt": 1795869339081,
  "error": "boom: this handler always fails"
}
```

**Failed** (no handler, using `{"name":"nope"}`):

```json
{
  "id": "19c48faa-8df7-4ae5-9cef-648f882c5e5b",
  "queue": "default",
  "name": "nope",
  "payload": {},
  "status": "failed",
  "attempts": 1,
  "createdAt": 1795869339086,
  "startedAt": 1795869339334,
  "finishedAt": 1795869339335,
  "error": "no handler registered for \"nope\""
}
```

**Active** (`sleep` still running, read it within 3 seconds):

```json
{
  "id": "4383f678-1c96-4a24-bf9c-44bc68ae2094",
  "queue": "default",
  "name": "sleep",
  "payload": { "ms": 3000 },
  "status": "active",
  "attempts": 1,
  "createdAt": 1795869339131,
  "startedAt": 1795869339334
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

```bash
curl -s $BASE/queue/stats
```

Idle:

```json
{ "queue": "default", "waiting": 0, "active": 0 }
```

Two jobs submitted and no worker running:

```json
{ "queue": "default", "waiting": 2, "active": 0 }
```

One job running on a worker:

```json
{ "queue": "default", "waiting": 0, "active": 1 }
```

Completed and failed jobs are not counted here. Read them with `GET /jobs/:id`.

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

| #   | Step                                                          | Expected                                                        |
| --- | ------------------------------------------------------------- | --------------------------------------------------------------- |
| 1   | `GET /health/live`                                            | `200`, `{"status":"ok"}`                                        |
| 2   | `GET /health/ready`                                           | `200`, both checks `true`                                       |
| 3   | `GET /queue/stats`                                            | `200`, `waiting` 0, `active` 0                                  |
| 4   | `POST /jobs` with `echo` and a payload                        | `202`, `status: "waiting"`, `attempts: 0`                       |
| 5   | `GET /jobs/$ID` one second later                              | `completed`, `attempts: 1`, `result.echoed` equals your payload |
| 6   | `POST /jobs` with `boom`, then `GET` it                       | `failed`, `error` is `boom: this handler always fails`          |
| 7   | `POST /jobs` with an unknown name, then `GET` it              | `failed`, `error` mentions `no handler registered`              |
| 8   | `POST /jobs` with `sleep` `{"ms":3000}`, `GET` it immediately | `active`, no `finishedAt`                                       |
| 9   | `GET /queue/stats` during step 8                              | `active: 1`                                                     |
| 10  | `GET` the step 8 job again after 4 seconds                    | `completed`, `result.sleptMs` is `3000`                         |
| 11  | `POST /jobs` with `{}`                                        | `400`, `validation_error`, `issues[0].path` is `name`           |
| 12  | `POST /jobs` with `{nope`                                     | `400`, `bad_request`                                            |
| 13  | `GET /jobs/abc`                                               | `400`, `validation_error`                                       |
| 14  | `GET /jobs/3f0c1c1e-8f0e-4c5e-9d3a-0d5b3f6c7a10`              | `404`, `not_found`                                              |
| 15  | Stop the worker, `POST /jobs` x3, then `GET /queue/stats`     | `waiting: 3`. Restart the worker and it drains to `0`           |
| 16  | `docker compose stop redis`, `GET /health/ready`              | `503`, `redis: false`. Also `GET /health/live` is still `200`   |
| 17  | `docker compose start redis`, `GET /health/ready`             | `200` again                                                     |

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

## Known limitation (Phase 2 fixes it)

If you `kill -9` a worker while it runs a `sleep` job, that job stays `active` forever and a new worker will not pick it up. This is expected until leases and the reaper arrive in Phase 2.

## Keeping this file honest

This file documents Phase 1. Each later phase that changes an endpoint or response shape must update it in the same pull request.
