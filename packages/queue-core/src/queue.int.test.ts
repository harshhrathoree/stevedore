import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Queue, type ClaimedJob, type QueueOptions } from './queue.js';

const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://localhost:6379';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** claim() that fails the test with a clear message instead of returning null. */
async function claimOrThrow(queue: Queue): Promise<ClaimedJob> {
  const job = await queue.claim();
  if (!job) throw new Error('expected a job to be claimable, but the queue was empty');
  return job;
}

describe('Queue (real Redis)', () => {
  let redis: Redis;
  const queueName = `test-${randomUUID().slice(0, 8)}`;

  /** Short lease and tiny backoff so time-based behaviour is testable in milliseconds. */
  const options = (overrides: Partial<QueueOptions> = {}): QueueOptions => ({
    name: queueName,
    retentionSeconds: 60,
    leaseMs: 60_000,
    maxAttempts: 3,
    backoff: { baseMs: 1, maxMs: 2 },
    ...overrides,
  });
  const makeQueue = (overrides: Partial<QueueOptions> = {}, conn: Redis = redis): Queue =>
    new Queue(conn, options(overrides));

  beforeAll(() => {
    redis = new Redis(REDIS_URL);
  });

  // Each test starts from an empty queue: delete every key this suite created.
  afterEach(async () => {
    const keys = await redis.keys(`stevedore:{${queueName}}:*`);
    if (keys.length > 0) await redis.del(...keys);
  });

  afterAll(async () => {
    await redis.quit();
  });

  describe('enqueue and claim', () => {
    it('stores a waiting job that getJob can read back', async () => {
      const queue = makeQueue();
      const job = await queue.enqueue('send-email', { to: 'a@b.c' });
      expect(job.status).toBe('waiting');
      expect(job.attempts).toBe(0);
      expect(job.maxAttempts).toBe(3);
      expect(await queue.getJob(job.id)).toEqual(job);
      expect(await queue.stats()).toEqual({ waiting: 1, active: 0, delayed: 0, dead: 0 });
    });

    it('lets a single job override maxAttempts', async () => {
      const queue = makeQueue();
      const job = await queue.enqueue('a', {}, { maxAttempts: 7 });
      expect(job.maxAttempts).toBe(7);
    });

    it('getJob returns null for an unknown id', async () => {
      expect(await makeQueue().getJob('nope')).toBeNull();
    });

    it('claim returns null when the queue is empty', async () => {
      expect(await makeQueue().claim()).toBeNull();
    });

    it('claims FIFO, leases the job and issues a unique token per claim', async () => {
      const queue = makeQueue();
      const first = await queue.enqueue('a');
      const second = await queue.enqueue('b');

      const c1 = await queue.claim();
      const c2 = await queue.claim();

      expect(c1?.id).toBe(first.id);
      expect(c2?.id).toBe(second.id);
      expect(c1?.status).toBe('active');
      expect(c1?.attempts).toBe(1);
      expect(c1?.leaseExpiresAt).toBeGreaterThan(c1?.startedAt ?? Infinity);
      expect(c1?.token).not.toBe(c2?.token);
      expect(await queue.stats()).toEqual({ waiting: 0, active: 2, delayed: 0, dead: 0 });
    });

    it('CONCURRENCY: 20 racing claimers on 100 jobs never get the same job twice', async () => {
      const total = 100;
      const seed = makeQueue();
      const enqueued = await Promise.all(Array.from({ length: total }, () => seed.enqueue('work')));
      const expectedIds = new Set(enqueued.map((j) => j.id));

      // Separate connections = genuinely concurrent clients, like separate worker processes.
      const connections = Array.from({ length: 20 }, () => new Redis(REDIS_URL));
      try {
        const claimed = await Promise.all(
          connections.map(async (conn) => {
            const q = makeQueue({}, conn);
            const mine: string[] = [];
            for (;;) {
              const job = await q.claim();
              if (!job) return mine;
              mine.push(job.id);
            }
          }),
        );
        const all = claimed.flat();
        expect(all).toHaveLength(total); // nothing lost
        expect(new Set(all).size).toBe(total); // nothing claimed twice
        expect(new Set(all)).toEqual(expectedIds);
      } finally {
        await Promise.all(connections.map((c) => c.quit()));
      }
    });
  });

  describe('complete', () => {
    it('moves active -> completed, stores the result and clears the lease', async () => {
      const queue = makeQueue();
      const { id } = await queue.enqueue('a');
      const claimed = await claimOrThrow(queue);
      expect(await queue.complete(claimed, { sent: true })).toBe(true);

      const done = await queue.getJob(id);
      expect(done?.status).toBe('completed');
      expect(done?.result).toEqual({ sent: true });
      expect(done?.finishedAt).toBeTypeOf('number');
      expect(done?.token).toBeUndefined();
      expect(done?.leaseExpiresAt).toBeUndefined();
      expect(await queue.stats()).toEqual({ waiting: 0, active: 0, delayed: 0, dead: 0 });
    });

    it('rejects a duplicate ack: a completed job cannot be finished again', async () => {
      const queue = makeQueue();
      await queue.enqueue('a');
      const claimed = await claimOrThrow(queue);
      expect(await queue.complete(claimed)).toBe(true);
      expect(await queue.complete(claimed)).toBe(false);
      expect(await queue.fail(claimed, 'late')).toBe('stale');
      expect((await queue.getJob(claimed.id))?.status).toBe('completed');
    });

    it('rejects a wrong token even while the job is active', async () => {
      const queue = makeQueue();
      await queue.enqueue('a');
      const claimed = await claimOrThrow(queue);
      expect(await queue.complete({ id: claimed.id, token: 'forged' })).toBe(false);
      expect((await queue.getJob(claimed.id))?.status).toBe('active');
    });

    it('expires completed jobs after the retention period', async () => {
      const queue = makeQueue({ retentionSeconds: 1 });
      await queue.enqueue('a');
      const claimed = await claimOrThrow(queue);
      await queue.complete(claimed);
      await sleep(1200);
      expect(await queue.getJob(claimed.id)).toBeNull();
    });
  });

  describe('retries and the dead-letter queue', () => {
    it('fail schedules a retry (delayed) while attempts remain', async () => {
      const queue = makeQueue();
      await queue.enqueue('a');
      const claimed = await claimOrThrow(queue);
      expect(await queue.fail(claimed, 'smtp down')).toBe('delayed');

      const job = await queue.getJob(claimed.id);
      expect(job).toMatchObject({ status: 'delayed', attempts: 1, error: 'smtp down' });
      expect(job?.nextRunAt).toBeTypeOf('number');
      expect(job?.token).toBeUndefined();
      expect(await queue.stats()).toEqual({ waiting: 0, active: 0, delayed: 1, dead: 0 });
    });

    it('a delayed job is NOT claimable until promoted, and only once its time is due', async () => {
      const queue = makeQueue({ backoff: { baseMs: 400, maxMs: 400 } });
      await queue.enqueue('a');
      await queue.fail(await claimOrThrow(queue), 'oops');

      expect(await queue.claim()).toBeNull();
      expect(await queue.promoteDue()).toBe(0); // not due yet
      await sleep(450);
      expect(await queue.promoteDue()).toBe(1);
      expect((await queue.claim())?.attempts).toBe(2);
    });

    it('goes dead after maxAttempts failures and lands in the DLQ', async () => {
      const queue = makeQueue({ maxAttempts: 2 });
      const { id } = await queue.enqueue('a');

      expect(await queue.fail(await claimOrThrow(queue), 'try 1')).toBe('delayed');
      await sleep(10);
      await queue.promoteDue();
      expect(await queue.fail(await claimOrThrow(queue), 'try 2')).toBe('dead');

      const dead = await queue.getJob(id);
      expect(dead).toMatchObject({ status: 'dead', attempts: 2, error: 'try 2' });
      expect(await queue.stats()).toEqual({ waiting: 0, active: 0, delayed: 0, dead: 1 });
      expect((await queue.listDead()).map((j) => j.id)).toEqual([id]);
    });

    it('a non-retryable failure goes straight to the DLQ even with attempts left', async () => {
      const queue = makeQueue();
      await queue.enqueue('a');
      const claimed = await claimOrThrow(queue);
      expect(await queue.fail(claimed, 'bad input', { retryable: false })).toBe('dead');
      expect((await queue.getJob(claimed.id))?.attempts).toBe(1);
    });

    it('replay moves a dead job back to waiting with a fresh attempt budget', async () => {
      const queue = makeQueue({ maxAttempts: 1 });
      const { id } = await queue.enqueue('a');
      await queue.fail(await claimOrThrow(queue), 'dead on arrival');

      expect(await queue.replay(id)).toBe(true);
      const job = await queue.getJob(id);
      expect(job).toMatchObject({ status: 'waiting', attempts: 0 });
      expect(job?.error).toBeUndefined();
      expect(await queue.stats()).toEqual({ waiting: 1, active: 0, delayed: 0, dead: 0 });
      expect((await queue.claim())?.id).toBe(id);
    });

    it('replay and purge return false for a job that is not in the DLQ', async () => {
      const queue = makeQueue();
      const { id } = await queue.enqueue('a');
      expect(await queue.replay(id)).toBe(false);
      expect(await queue.purge(id)).toBe(false);
      expect((await queue.getJob(id))?.status).toBe('waiting'); // untouched
    });

    it('purge permanently deletes a dead job', async () => {
      const queue = makeQueue({ maxAttempts: 1 });
      const { id } = await queue.enqueue('a');
      await queue.fail(await claimOrThrow(queue), 'x');
      expect(await queue.purge(id)).toBe(true);
      expect(await queue.getJob(id)).toBeNull();
      expect(await queue.listDead()).toEqual([]);
    });

    it('listDead returns newest first and honours the limit', async () => {
      const queue = makeQueue({ maxAttempts: 1 });
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        ids.push((await queue.enqueue('a')).id);
        await queue.fail(await claimOrThrow(queue), `e${i}`);
        await sleep(5);
      }
      expect((await queue.listDead()).map((j) => j.id)).toEqual([...ids].reverse());
      expect(await queue.listDead(2)).toHaveLength(2);
    });
  });

  describe('leases, heartbeats and the reaper', () => {
    it('heartbeat pushes the lease deadline forward', async () => {
      const queue = makeQueue({ leaseMs: 5000 });
      await queue.enqueue('a');
      const claimed = await claimOrThrow(queue);
      await sleep(30);
      expect(await queue.heartbeat(claimed)).toBe(true);
      const after = await queue.getJob(claimed.id);
      expect(after?.leaseExpiresAt).toBeGreaterThan(claimed.leaseExpiresAt ?? Infinity);
    });

    it('reaper ignores jobs whose lease is still valid', async () => {
      const queue = makeQueue({ leaseMs: 60_000 });
      await queue.enqueue('a');
      await queue.claim();
      expect(await queue.reapExpired()).toEqual([]);
      expect((await queue.stats()).active).toBe(1);
    });

    it('CRASH RECOVERY: an expired lease is reaped and the job is re-queued', async () => {
      const queue = makeQueue({ leaseMs: 100 });
      const { id } = await queue.enqueue('a');
      await queue.claim(); // the "worker" now dies: it never heartbeats or acks
      await sleep(150);

      expect(await queue.reapExpired()).toEqual([{ id, outcome: 'requeued' }]);
      const job = await queue.getJob(id);
      expect(job).toMatchObject({ status: 'waiting', attempts: 1 });
      expect(job?.error).toMatch(/lease expired/);
      expect(job?.token).toBeUndefined();

      const second = await queue.claim(); // a healthy worker picks it up
      expect(second?.id).toBe(id);
      expect(second?.attempts).toBe(2);
    });

    it('a heartbeating worker keeps its job past the original lease', async () => {
      const queue = makeQueue({ leaseMs: 200 });
      await queue.enqueue('a');
      const claimed = await claimOrThrow(queue);
      for (let i = 0; i < 4; i++) {
        await sleep(100);
        expect(await queue.heartbeat(claimed)).toBe(true);
      }
      // 400ms elapsed, double the lease, yet nothing is reapable.
      expect(await queue.reapExpired()).toEqual([]);
    });

    it('reaping a job on its last attempt sends it to the DLQ', async () => {
      const queue = makeQueue({ leaseMs: 100, maxAttempts: 1 });
      const { id } = await queue.enqueue('a');
      await queue.claim();
      await sleep(150);
      expect(await queue.reapExpired()).toEqual([{ id, outcome: 'dead' }]);
      expect((await queue.getJob(id))?.status).toBe('dead');
      expect((await queue.stats()).dead).toBe(1);
    });

    it('ZOMBIE FENCING: a worker that lost its lease cannot heartbeat, complete or fail', async () => {
      const queue = makeQueue({ leaseMs: 100 });
      const { id } = await queue.enqueue('a');
      const zombie = await claimOrThrow(queue); // worker A stalls (long GC pause, frozen VM...)
      await sleep(150);
      await queue.reapExpired();
      const healthy = await claimOrThrow(queue); // worker B legitimately takes over
      expect(healthy.id).toBe(id);
      expect(healthy.token).not.toBe(zombie.token);

      // Worker A wakes up and tries to carry on.
      expect(await queue.heartbeat(zombie)).toBe(false);
      expect(await queue.complete(zombie, 'stale result')).toBe(false);
      expect(await queue.fail(zombie, 'stale failure')).toBe('stale');

      // None of that touched worker B's claim.
      expect(await queue.getJob(id)).toMatchObject({ status: 'active', token: healthy.token });
      expect(await queue.complete(healthy, 'real result')).toBe(true);
      expect((await queue.getJob(id))?.result).toBe('real result');
    });

    it('CONCURRENCY: 10 reapers racing on 50 expired jobs requeue each job exactly once', async () => {
      const queue = makeQueue({ leaseMs: 100 });
      const total = 50;
      const ids = new Set<string>();
      for (let i = 0; i < total; i++) ids.add((await queue.enqueue('a')).id);
      for (let i = 0; i < total; i++) await queue.claim();
      await sleep(150);

      const connections = Array.from({ length: 10 }, () => new Redis(REDIS_URL));
      try {
        const results = await Promise.all(
          connections.map((conn) => makeQueue({ leaseMs: 100 }, conn).reapExpired()),
        );
        const reapedIds = results.flat().map((r) => r.id);
        expect(reapedIds).toHaveLength(total); // every job handled...
        expect(new Set(reapedIds)).toEqual(ids); // ...exactly the right ones...
        expect(new Set(reapedIds).size).toBe(total); // ...and never twice
        expect(await queue.stats()).toEqual({ waiting: total, active: 0, delayed: 0, dead: 0 });
      } finally {
        await Promise.all(connections.map((c) => c.quit()));
      }
    });
  });
});
