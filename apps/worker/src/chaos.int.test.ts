import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Queue, type Job } from '@stevedore/queue-core';

/**
 * CHAOS TEST: real worker OS processes, killed with SIGKILL mid-job.
 * `kill -9` cannot be caught, so the worker gets no chance to clean up - exactly like
 * an OOM kill, a power cut or a crashed container. The only thing that can save the
 * jobs is the lease + reaper machinery.
 */
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://localhost:6379';
const WORKER_ENTRY = fileURLToPath(new URL('./index.ts', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
// The worker's tsconfig maps @stevedore/* imports to SOURCE files. Without it the spawned
// process would resolve them through package.json to dist/, making this test depend on
// whether (and when) `npm run build` last ran.
const WORKER_TSCONFIG = fileURLToPath(new URL('../tsconfig.json', import.meta.url));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('chaos: workers killed with SIGKILL', () => {
  const queueName = `chaos-${randomUUID().slice(0, 8)}`;
  let redis: Redis;
  let queue: Queue;
  const children = new Set<ChildProcess>();

  beforeAll(() => {
    redis = new Redis(REDIS_URL);
    queue = new Queue(redis, {
      name: queueName,
      retentionSeconds: 120,
      leaseMs: 1500, // short, so recovery is observable in seconds, not minutes
      maxAttempts: 5,
      backoff: { baseMs: 10, maxMs: 50 },
    });
  });

  afterEach(async () => {
    for (const child of children) child.kill('SIGKILL');
    children.clear();
    const keys = await redis.keys(`stevedore:{${queueName}}:*`);
    if (keys.length > 0) await redis.del(...keys);
  });

  afterAll(async () => {
    await redis.quit();
  });

  function startWorker(concurrency = 4): ChildProcess {
    // IMPORTANT: `node --import tsx`, NOT the `tsx` CLI. The CLI is a wrapper that spawns
    // the real worker as a CHILD process, so SIGKILL would kill only the wrapper and leave
    // the worker running as an orphan - the "crashed" worker would keep processing jobs and
    // the test would prove nothing. With --import there is exactly one process to kill.
    const child = spawn(process.execPath, ['--import', 'tsx', WORKER_ENTRY], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        TSX_TSCONFIG_PATH: WORKER_TSCONFIG,
        NODE_ENV: 'test',
        LOG_LEVEL: 'silent',
        REDIS_URL,
        WORKER_QUEUE: queueName,
        WORKER_CONCURRENCY: String(concurrency),
        WORKER_POLL_INTERVAL_MS: '20',
        LEASE_MS: '1500',
        MAINTENANCE_INTERVAL_MS: '100',
        JOB_MAX_ATTEMPTS: '5',
        RETRY_BASE_DELAY_MS: '10',
        RETRY_MAX_DELAY_MS: '50',
      },
      stdio: 'ignore',
    });
    children.add(child);
    return child;
  }

  async function waitUntil(check: () => Promise<boolean>, timeoutMs: number): Promise<void> {
    const start = Date.now();
    while (!(await check())) {
      if (Date.now() - start > timeoutMs) throw new Error(`condition not met in ${timeoutMs}ms`);
      await sleep(50);
    }
  }

  it('loses no job when every worker is SIGKILLed mid-run and a fresh worker takes over', async () => {
    const total = 12;
    const jobs: Job[] = [];
    // 2.5 s jobs outlive the 1.5 s lease, so only heartbeats keep them alive.
    for (let i = 0; i < total; i++) {
      jobs.push(await queue.enqueue('sleep', { ms: 2500 }));
    }

    const doomed = [startWorker(), startWorker()];
    await waitUntil(async () => (await queue.stats()).active >= 4, 20_000);

    // kill -9 BOTH workers while jobs are in flight.
    for (const child of doomed) child.kill('SIGKILL');
    const stranded = (await queue.stats()).active;
    expect(stranded).toBeGreaterThan(0); // proof there was something to lose

    // A healthy worker arrives. The reaper must recover the stranded jobs.
    startWorker();
    await waitUntil(async () => {
      const s = await queue.stats();
      return s.waiting === 0 && s.active === 0 && s.delayed === 0;
    }, 60_000);

    const final = await Promise.all(jobs.map((j) => queue.getJob(j.id)));
    const completed = final.filter((j) => j?.status === 'completed');
    expect(completed).toHaveLength(total); // ZERO lost
    expect((await queue.stats()).dead).toBe(0); // and none gave up

    // The jobs that were stranded really did run more than once (crash recovery happened).
    const retried = final.filter((j) => (j?.attempts ?? 0) > 1);
    expect(retried.length).toBeGreaterThanOrEqual(stranded);
  }, 90_000);

  it('a long job survives well past its lease because the worker keeps heartbeating', async () => {
    const job = await queue.enqueue('sleep', { ms: 4000 }); // > 2x the 1.5s lease
    startWorker(1);
    await waitUntil(async () => (await queue.getJob(job.id))?.status === 'completed', 20_000);
    expect((await queue.getJob(job.id))?.attempts).toBe(1); // never reaped, never retried
  }, 30_000);

  it('retries a flaky job until it succeeds, then reports the attempt that worked', async () => {
    const job = await queue.enqueue('flaky');
    startWorker(1);
    await waitUntil(async () => (await queue.getJob(job.id))?.status === 'completed', 20_000);
    const done = await queue.getJob(job.id);
    expect(done?.result).toEqual({ succeededOnAttempt: 2 });
    expect(done?.attempts).toBe(2);
  }, 30_000);

  it('buries an always-failing job in the DLQ after maxAttempts, and replay revives it', async () => {
    const job = await queue.enqueue('boom', {}, { maxAttempts: 3 });
    startWorker(1);
    await waitUntil(async () => (await queue.stats()).dead === 1, 20_000);
    expect(await queue.getJob(job.id)).toMatchObject({
      status: 'dead',
      attempts: 3,
      error: 'boom: this handler always fails',
    });

    expect(await queue.replay(job.id)).toBe(true);
    await waitUntil(async () => (await queue.stats()).dead === 1, 20_000); // dies again
    expect((await queue.getJob(job.id))?.attempts).toBe(3); // a full fresh budget was used
  }, 30_000);

  it('sends a NonRetryableError to the DLQ after exactly one attempt', async () => {
    const job = await queue.enqueue('invalid');
    startWorker(1);
    await waitUntil(async () => (await queue.stats()).dead === 1, 20_000);
    expect(await queue.getJob(job.id)).toMatchObject({ status: 'dead', attempts: 1 });
  }, 30_000);
});
