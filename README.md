# Stevedore

A reliable distributed job queue built from scratch in **Node.js + TypeScript**, backed by **Redis** (hot queue state) and **PostgreSQL** (durable history).

> A _stevedore_ loads and unloads cargo at a port. Here, workers do that with jobs.

**Problem it solves:** background jobs must survive worker crashes, transient failures and traffic bursts without being lost or blocking other work.

## Status

| Phase | Theme                                                    | State    |
| ----- | -------------------------------------------------------- | -------- |
| 0     | Foundations (tooling, config, logging, health, CI)       | **Done** |
| 1     | Core queue (job model, atomic enqueue/claim, worker)     | Planned  |
| 2     | Reliability (leases, heartbeats, retries, DLQ)           | Planned  |
| 3     | Scheduling (delay, priority, concurrency, idempotency)   | Planned  |
| 4     | Durability (Postgres history, reconciliation, query API) | Planned  |
| 5     | Observability (Prometheus, Grafana, correlation ids)     | Planned  |
| 6     | Chaos and load (k6, kill-worker, restart-Redis)          | Planned  |
| 7     | Production hardening (auth, images, docs, v1.0)          | Planned  |

## Tech stack

Node 22 LTS, TypeScript (strict, ESM), Fastify 5, Zod, Pino, ioredis, node-postgres, Vitest, ESLint (type-aware), Prettier, Husky + commitlint, Docker Compose, GitHub Actions.

## Quick start

```bash
nvm use                      # Node 22 (see .nvmrc)
npm install
cp .env.example .env
docker compose up -d         # Redis + Postgres
npm run dev:api              # API on http://localhost:3000
curl localhost:3000/health/ready
```

## Scripts

| Command             | What it does                                  |
| ------------------- | --------------------------------------------- |
| `npm run dev:api`   | Run the API with auto-reload (tsx watch)      |
| `npm run build`     | Compile all packages (`tsc -b`, project refs) |
| `npm run typecheck` | Type-check without emitting                   |
| `npm run lint`      | ESLint with strict type-aware rules           |
| `npm run format`    | Prettier write (`format:check` in CI)         |
| `npm test`          | Vitest, run once                              |

## Repository map

| Path                                   | Purpose                                                          |
| -------------------------------------- | ---------------------------------------------------------------- |
| `apps/api/src/index.ts`                | Process entrypoint: wiring, signal handling, graceful shutdown   |
| `apps/api/src/app.ts`                  | `buildApp()` factory: creates Fastify with injected dependencies |
| `apps/api/src/routes/health.ts`        | Liveness and readiness probes                                    |
| `packages/shared/src/config.ts`        | Zod-validated environment configuration                          |
| `packages/shared/src/logger.ts`        | Pino structured logger factory                                   |
| `packages/shared/src/connections.ts`   | Redis and Postgres client factories                              |
| `tsconfig.base.json`                   | Strict compiler options shared by every package                  |
| `tsconfig.json`                        | Solution file: project references used by `tsc -b`               |
| `eslint.config.js`, `.prettierrc.json` | Lint and format rules                                            |
| `vitest.config.ts`                     | Test runner config                                               |
| `.husky/`, `commitlint.config.js`      | Git hooks: lint-staged on commit, Conventional Commits enforced  |
| `docker-compose.yml`                   | Local Redis (AOF on) and Postgres                                |
| `.github/workflows/ci.yml`             | CI: lint, format, typecheck, test, build                         |
| `docs/learn/`                          | Per-phase learning notes                                         |

See [FLOW.md](FLOW.md) for how the pieces interact at runtime.

## Conventions

- Conventional Commits (`feat(scope): ...`), enforced by commitlint.
- One branch per phase, merged to `main` by PR.
- Configuration only via environment variables, validated at startup.
