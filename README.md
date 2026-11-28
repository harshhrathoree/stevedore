# Stevedore

A reliable distributed job queue built from scratch in **Node.js + TypeScript**, backed by **Redis** (hot queue state) and **PostgreSQL** (durable history).

> A _stevedore_ loads and unloads cargo at a port. Here, workers do that with jobs.

**Problem it solves:** background jobs must survive worker crashes, transient failures and traffic bursts without being lost or blocking other work.

## Status

| Phase | Theme                                                    | State    |
| ----- | -------------------------------------------------------- | -------- |
| 0     | Foundations (tooling, config, logging, health, CI)       | **Done** |
| 1     | Core queue (job model, atomic enqueue/claim, worker)     | **Done** |
| 2     | Reliability (leases, heartbeats, retries, DLQ)           | **Done** |
| 3     | Scheduling (delay, priority, concurrency, idempotency)   | Planned  |
| 4     | Durability (Postgres history, reconciliation, query API) | Planned  |
| 5     | Observability (Prometheus, Grafana, correlation ids)     | Planned  |
| 6     | Chaos and load (k6, kill-worker, restart-Redis)          | Planned  |
| 7     | Production hardening (auth, images, docs, v1.0)          | Planned  |

**Delivery guarantee:** at-least-once. A worker killed mid-job loses its lease, and another worker re-runs the job, so handlers should be idempotent. Late results from a presumed-dead worker are rejected by a fencing token.

## Tech stack

Node 22 LTS, TypeScript (strict, ESM), Fastify 5, Zod, Pino, ioredis (Lua scripts), node-postgres, Vitest, ESLint (type-aware), Prettier, Husky + commitlint, Docker Compose, GitHub Actions.

## Quick start

```bash
nvm use                      # Node 22 (see .nvmrc)
npm install
cp .env.example .env
docker compose up -d         # Redis + Postgres
npm run dev:api              # terminal 1: API on http://localhost:3000
npm run dev:worker           # terminal 2: worker (run several for parallelism)

# submit a job and read it back
curl -X POST localhost:3000/jobs -H 'content-type: application/json' \
  -d '{"name":"echo","payload":{"hello":"world"}}'
curl localhost:3000/jobs/<id>
curl localhost:3000/queue/stats
```

Built-in demo handlers (`apps/worker/src/handlers.ts`): `echo`, `sleep` (`{"ms": 100}`), `boom` (retries, then dead), `flaky` (fails once, then succeeds), `invalid` (non-retryable, straight to the DLQ).

## API

| Method | Path               | Result                                                                          |
| ------ | ------------------ | ------------------------------------------------------------------------------- |
| POST   | `/jobs`            | `202` + job. Body: `{ "name": string, "payload"?: any, "maxAttempts"?: 1..20 }` |
| GET    | `/jobs/:id`        | `200` job, `404` if unknown or expired                                          |
| GET    | `/queue/stats`     | `{ queue, waiting, active, delayed, dead }`                                     |
| GET    | `/dead`            | `{ count, jobs }`, newest first (`?limit=` 1..200)                              |
| POST   | `/dead/:id/replay` | `202` back to `waiting` with fresh attempts, `404` if not dead                  |
| DELETE | `/dead/:id`        | `204` permanently removed, `404` if not dead                                    |
| GET    | `/health/live`     | Process is alive                                                                |
| GET    | `/health/ready`    | `200`, or `503` if Redis/Postgres is down                                       |

Errors are JSON: `{ "error": "validation_error" \| "not_found" \| "bad_request" \| "internal_error", "message": string }`.

Full request and response examples, error formats and a manual test checklist are in [API.md](API.md).

## Configuration (environment variables)

| Variable                  | Default | Meaning                                                      |
| ------------------------- | ------- | ------------------------------------------------------------ |
| `LEASE_MS`                | 30000   | How long a claim lasts without a heartbeat                   |
| `MAINTENANCE_INTERVAL_MS` | 1000    | How often a worker promotes retries and reaps expired leases |
| `JOB_MAX_ATTEMPTS`        | 3       | Default total tries per job (override with `maxAttempts`)    |
| `RETRY_BASE_DELAY_MS`     | 1000    | First retry waits up to this; doubles each attempt           |
| `RETRY_MAX_DELAY_MS`      | 60000   | Cap on the backoff (must be at least the base)               |

The rest (`PORT`, `REDIS_URL`, `WORKER_CONCURRENCY`...) are listed in `.env.example`.

## Scripts

| Command              | What it does                                   |
| -------------------- | ---------------------------------------------- |
| `npm run dev:api`    | Run the API with auto-reload (tsx watch)       |
| `npm run dev:worker` | Run a worker with auto-reload                  |
| `npm run build`      | Compile all packages (`tsc -b`, project refs)  |
| `npm run typecheck`  | Type-check every package without emitting      |
| `npm run lint`       | ESLint with strict type-aware rules            |
| `npm run format`     | Prettier write (`format:check` in CI)          |
| `npm test`           | Unit tests (no external services)              |
| `npm run test:int`   | Integration tests (needs Redis on `REDIS_URL`) |

## Repository map

| Path                                   | Purpose                                                                    |
| -------------------------------------- | -------------------------------------------------------------------------- |
| `packages/queue-core/src/job.ts`       | Job type, status list and `parseJob` (Redis strings -> typed Job via Zod)  |
| `packages/queue-core/src/keys.ts`      | Redis key layout and queue-name validation (hash tags)                     |
| `packages/queue-core/src/scripts.ts`   | The Lua scripts: enqueue, claim, heartbeat, complete, fail, reap, DLQ      |
| `packages/queue-core/src/backoff.ts`   | Exponential backoff with jitter (pure function)                            |
| `packages/queue-core/src/options.ts`   | Config -> `Queue` options                                                  |
| `packages/queue-core/src/queue.ts`     | `Queue` class: typed facade over the scripts                               |
| `packages/queue-core/src/*.test.ts`    | Unit tests; `queue.int.test.ts` runs against real Redis                    |
| `packages/shared/src/config.ts`        | Zod-validated environment configuration                                    |
| `packages/shared/src/logger.ts`        | Pino structured logger factory                                             |
| `packages/shared/src/connections.ts`   | Redis and Postgres client factories                                        |
| `packages/shared/src/shutdown.ts`      | Reusable graceful shutdown (used by API and worker)                        |
| `apps/api/src/index.ts`                | API entrypoint: wiring and shutdown                                        |
| `apps/api/src/app.ts`                  | `buildApp()` factory + central error handler                               |
| `apps/api/src/routes/health.ts`        | Liveness and readiness probes                                              |
| `apps/api/src/routes/jobs.ts`          | Submit job, get job, queue stats, dead-letter queue                        |
| `apps/worker/src/index.ts`             | Worker entrypoint: wiring and shutdown                                     |
| `apps/worker/src/worker.ts`            | `Worker`: claim loops, heartbeats, lease-loss abort, maintenance loop      |
| `apps/worker/src/errors.ts`            | `NonRetryableError` for handlers                                           |
| `apps/worker/src/chaos.int.test.ts`    | Kills real worker processes with SIGKILL and checks recovery               |
| `apps/worker/src/handlers.ts`          | Job-name -> function registry (demo handlers)                              |
| `tsconfig.base.json`, `tsconfig.json`  | Strict compiler options; project-reference solution file                   |
| `eslint.config.js`, `.prettierrc.json` | Lint and format rules                                                      |
| `vitest.config.ts`                     | Unit test config                                                           |
| `vitest.int.config.ts`                 | Integration test config (serial, real Redis)                               |
| `.husky/`, `commitlint.config.js`      | Git hooks: lint-staged on commit, Conventional Commits enforced            |
| `docker-compose.yml`                   | Local Redis (AOF on) and Postgres                                          |
| `.github/workflows/ci.yml`             | CI with a Redis service: lint, format, typecheck, unit, integration, build |
| `API.md`                               | Endpoint reference with real responses and a manual test checklist         |
| `docs/learn/`                          | Per-phase learning notes                                                   |

See [FLOW.md](FLOW.md) for how the pieces interact at runtime.

## Conventions

- Conventional Commits (`feat(scope): ...`), enforced by commitlint.
- One branch per phase, merged to `main` by PR.
- Configuration only via environment variables, validated at startup.
