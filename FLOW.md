# Flow

How the system runs and why each file exists. Updated after every phase.

## Current scope: Phase 0 (foundations)

No jobs yet. The service starts, validates config, connects to dependencies, serves health probes and shuts down cleanly.

## Startup flow

```mermaid
sequenceDiagram
  participant P as process (index.ts)
  participant C as config.ts
  participant L as logger.ts
  participant K as connections.ts
  participant A as app.ts
  P->>C: loadConfig(process.env)
  C-->>P: typed Config or throw (fail fast)
  P->>L: createLogger(config, "api")
  P->>K: createRedis / createPgPool
  P->>A: buildApp({ logger, redis, pgPool })
  A-->>P: Fastify instance (not listening)
  P->>P: register SIGTERM/SIGINT handlers
  P->>A: app.listen(host, port)
```

## Request flow (health)

1. Request hits Fastify (a request id is read from `x-request-id` or generated).
2. `routes/health.ts` handles it:
   - `GET /health/live` returns 200 if the process runs. No dependency checks.
   - `GET /health/ready` pings Redis and runs `SELECT 1` on Postgres in parallel. 200 if both pass, 503 `degraded` otherwise.
3. Pino logs the request and response with the request id.

## Shutdown flow

SIGTERM or SIGINT -> `shutdown()` -> start force-exit timer (`SHUTDOWN_TIMEOUT_MS`) -> `app.close()` (drain in-flight requests) -> `redis.quit()` and `pgPool.end()` -> exit 0. Timer expiry or error -> exit 1.

## File responsibilities

| File                                 | Why it exists                                                               |
| ------------------------------------ | --------------------------------------------------------------------------- |
| `packages/shared/src/config.ts`      | One validated, typed source of config. Prevents bad env from failing late.  |
| `packages/shared/src/logger.ts`      | Same log format in every service. Redacts secrets. JSON in prod.            |
| `packages/shared/src/connections.ts` | One place to tune Redis and Postgres client behaviour.                      |
| `apps/api/src/app.ts`                | Separates building the app from listening, so tests use `app.inject()`.     |
| `apps/api/src/routes/health.ts`      | Orchestrator probes: restart vs stop-routing decisions.                     |
| `apps/api/src/index.ts`              | The only file with side effects: reads env, opens sockets, handles signals. |

## Planned (not built yet)

Phase 1 adds `packages/queue-core` (job state machine and Lua scripts), job routes in the API and `apps/worker`.
