# Phase 0 learning notes: foundations

## 1. Monorepo with npm workspaces

- Root `package.json` has `"workspaces": ["packages/*", "apps/*"]`. npm symlinks each workspace into `node_modules/@stevedore/*`, so `import ... from '@stevedore/shared'` resolves to local code.
- Why: later phases add `queue-core`, `worker` and more. They share types and config without publishing to npm.
- `packages/` = libraries, `apps/` = runnable processes.

## 2. TypeScript strictness (`tsconfig.base.json`)

| Flag                         | What it prevents                                                      |
| ---------------------------- | --------------------------------------------------------------------- |
| `strict`                     | Implicit `any`, unchecked null/undefined                              |
| `noUncheckedIndexedAccess`   | `arr[0]` is `T \| undefined`, so you must handle empty arrays         |
| `exactOptionalPropertyTypes` | `{ a?: string }` cannot be set to `undefined` by accident             |
| `verbatimModuleSyntax`       | Forces `import type`, so type-only imports vanish at build            |
| `module: NodeNext`           | Mirrors how Node resolves ESM; relative imports need `.js` extensions |

- **Project references** (`composite`, `tsc -b`): each package builds to its own `dist/`, in dependency order, incrementally.
- **Gotcha we hit:** the Fastify logger type did not match Pino's `Logger` under `exactOptionalPropertyTypes`. Fix: let TypeScript infer `buildApp`'s return type instead of annotating it.
- **Gotcha:** typescript-eslint supports TypeScript `<6.1`, so we pinned 6.0.3 even though 7.x exists. Always check peer dependency ranges before upgrading a toolchain.

## 3. ESM vs CommonJS

`"type": "module"` makes `.js` files ESM: `import`/`export`, top-level `await` (used in `index.ts`), and explicit `.js` extensions in relative imports (the compiler emits what you write).

## 4. Config: 12-factor and Zod (`config.ts`)

- Config comes from the environment, never from code. Same build runs in dev, CI and prod.
- Env vars are strings. `z.coerce.number()` converts, then validates range.
- **Fail fast:** a bad config crashes at startup with a readable message, not at 3am on first use.
- `z.infer<typeof schema>` derives the TypeScript type from the runtime schema, so type and validation can never drift.

## 5. Structured logging (`logger.ts`)

- JSON lines (`{"level":30,"msg":...}`) are machine-searchable. Pino is the fastest Node logger because it writes JSON and does formatting elsewhere.
- `pino-pretty` is used only in development.
- `redact` removes `authorization` and `cookie` headers from logs.
- `base: { service }` tags every line with the emitting service.

## 6. Build vs listen (`app.ts` vs `index.ts`)

- `buildApp(deps)` returns a Fastify instance that is not listening. Tests call `app.inject()`, which skips the network.
- **Dependency injection:** Redis and Postgres are passed in, so tests pass tiny fakes and never need real servers.
- `index.ts` is the only file with side effects.

## 7. Liveness vs readiness (`health.ts`)

- **Liveness:** "should I restart this?" Checks nothing external.
- **Readiness:** "should I send traffic?" Checks Redis and Postgres, returns 503 if either is down.
- If liveness checked Redis, a Redis blip would restart every API pod at once (a cascading failure).

## 8. Graceful shutdown (`index.ts`)

1. SIGTERM arrives (Docker/Kubernetes sends it first).
2. `app.close()` stops accepting connections and drains in-flight requests.
3. Close Redis and Postgres.
4. A force-exit timer (`.unref()` so it does not hold the process open) guarantees we never hang past the platform's SIGKILL.

This matters most for workers in Phase 2: an abrupt kill leaves a job half-done.

## 9. Docker Compose and Redis AOF

`--appendonly yes` makes Redis log every write so a restart replays them. Without it, a restart loses the queue. Healthchecks let other tooling wait until a service is truly ready.

## 10. Quality gates

- **ESLint strictTypeChecked** caught real issues: `async` functions with no `await`, promises not awaited (`no-floating-promises`), void-returning arrow functions.
- **Husky + lint-staged:** lint and format only staged files on each commit.
- **commitlint:** commit messages must follow Conventional Commits (`feat:`, `fix:`, `chore:`...). This feeds changelogs and reads well on GitHub.
- **CI** repeats everything on a clean machine, so "works on my laptop" is not enough to merge.

## Interview questions

1. Why separate liveness and readiness probes? What goes wrong if they are merged?
2. Why validate config at startup instead of when first used?
3. What does `noUncheckedIndexedAccess` change about `array[i]`?
4. What happens to in-flight requests when a container gets SIGTERM, and what if you ignore it?
5. Why pass dependencies into `buildApp` instead of importing a global Redis client?
6. What does Redis AOF protect against, and what does it not (hint: it is not a replica)?

## Try it yourself

- Run with `PORT=abc npm run dev:api` and read the error.
- `docker compose stop redis`, then `curl localhost:3000/health/ready`, then start Redis again.
- Send `kill -TERM <pid>` and watch the shutdown logs.
- Add a test for a new env var in `config.test.ts`.
