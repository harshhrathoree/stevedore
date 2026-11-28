import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Queue } from './queue.js';

const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://localhost:6379';

describe('Queue (real Redis)', () => {
  let redis: Redis;
  let queue: Queue;
  const queueName = `test-${randomUUID().slice(0, 8)}`;

  beforeAll(() => {
    redis = new Redis(REDIS_URL);
    queue = new Queue(redis, { name: queueName, retentionSeconds: 60 });
  });

  // Each test starts from an empty queue: delete every key this suite created.
  afterEach(async () => {
    const keys = await redis.keys(`stevedore:{${queueName}}:*`);
    if (keys.length > 0) await redis.del(...keys);
  });

  afterAll(async () => {
    await redis.quit();
  });

  it('enqueue stores a waiting job that getJob can read back', async () => {
    const job = await queue.enqueue('send-email', { to: 'a@b.c' });
    expect(job.status).toBe('waiting');
    expect(job.attempts).toBe(0);
    expect(await queue.getJob(job.id)).toEqual(job);
    expect(await queue.stats()).toEqual({ waiting: 1, active: 0 });
  });

  it('getJob returns null for an unknown id', async () => {
    expect(await queue.getJob('nope')).toBeNull();
  });

  it('claim returns null when the queue is empty', async () => {
    expect(await queue.claim()).toBeNull();
  });

  it('claims jobs in FIFO order and marks them active', async () => {
    const first = await queue.enqueue('a');
    const second = await queue.enqueue('b');

    const c1 = await queue.claim();
    const c2 = await queue.claim();

    expect(c1?.id).toBe(first.id);
    expect(c2?.id).toBe(second.id);
    expect(c1?.status).toBe('active');
    expect(c1?.attempts).toBe(1);
    expect(c1?.startedAt).toBeTypeOf('number');
    expect(await queue.stats()).toEqual({ waiting: 0, active: 2 });
  });

  it('complete moves active -> completed and stores the result', async () => {
    const job = await queue.enqueue('a');
    await queue.claim();
    expect(await queue.complete(job.id, { sent: true })).toBe(true);

    const done = await queue.getJob(job.id);
    expect(done?.status).toBe('completed');
    expect(done?.result).toEqual({ sent: true });
    expect(done?.finishedAt).toBeTypeOf('number');
    expect(await queue.stats()).toEqual({ waiting: 0, active: 0 });
  });

  it('fail moves active -> failed and stores the error', async () => {
    const job = await queue.enqueue('a');
    await queue.claim();
    expect(await queue.fail(job.id, 'smtp down')).toBe(true);
    expect(await queue.getJob(job.id)).toMatchObject({ status: 'failed', error: 'smtp down' });
  });

  it('rejects a duplicate ack: a finished job cannot be finished again', async () => {
    const job = await queue.enqueue('a');
    await queue.claim();
    expect(await queue.complete(job.id)).toBe(true);
    expect(await queue.complete(job.id)).toBe(false);
    expect(await queue.fail(job.id, 'late')).toBe(false);
    expect((await queue.getJob(job.id))?.status).toBe('completed');
  });

  it('cannot finish a job that was never claimed', async () => {
    const job = await queue.enqueue('a');
    expect(await queue.complete(job.id)).toBe(false);
    expect((await queue.getJob(job.id))?.status).toBe('waiting');
  });

  it('expires finished jobs after the retention period', async () => {
    const short = new Queue(redis, { name: queueName, retentionSeconds: 1 });
    const job = await short.enqueue('a');
    await short.claim();
    await short.complete(job.id);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(await short.getJob(job.id)).toBeNull();
  });

  it('CONCURRENCY: 20 racing claimers on 100 jobs never get the same job twice', async () => {
    const total = 100;
    const enqueued = await Promise.all(Array.from({ length: total }, () => queue.enqueue('work')));
    const expectedIds = new Set(enqueued.map((j) => j.id));

    // Separate connections = genuinely concurrent clients, like separate worker processes.
    const connections = Array.from({ length: 20 }, () => new Redis(REDIS_URL));
    try {
      const claimed = await Promise.all(
        connections.map(async (conn) => {
          const q = new Queue(conn, { name: queueName, retentionSeconds: 60 });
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
      expect(await queue.stats()).toEqual({ waiting: 0, active: total });
    } finally {
      await Promise.all(connections.map((c) => c.quit()));
    }
  });
});
