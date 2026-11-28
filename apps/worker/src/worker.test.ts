import { describe, expect, it, vi } from 'vitest';
import type { ClaimedJob, FailOutcome, ReapedJob } from '@stevedore/queue-core';
import { createLogger } from '@stevedore/shared';
import { NonRetryableError } from './errors.js';
import { Worker, type HandlerRegistry, type WorkerQueue } from './worker.js';

const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' }, 'test');

const job = (id: string, name = 'echo', attempts = 1): ClaimedJob => ({
  id,
  queue: 'q',
  name,
  payload: { n: 1 },
  status: 'active',
  attempts,
  maxAttempts: 3,
  createdAt: 0,
  token: `token-${id}`,
});

interface FakeQueueOptions {
  jobs?: ClaimedJob[];
  heartbeat?: () => Promise<boolean>;
  complete?: () => Promise<boolean>;
  failOutcome?: FailOutcome;
  reaped?: ReapedJob[];
}

/** A fake queue that serves a fixed list of jobs, then reports empty. */
function fakeQueue(options: FakeQueueOptions = {}) {
  const pending = [...(options.jobs ?? [])];
  const claim = vi.fn(() => Promise.resolve(pending.shift() ?? null));
  const heartbeat = vi.fn(options.heartbeat ?? (() => Promise.resolve(true)));
  const complete = vi.fn((_job: unknown, _result?: unknown) =>
    (options.complete ?? (() => Promise.resolve(true)))(),
  );
  const fail = vi.fn((_job: unknown, _error: string, _opts?: { retryable?: boolean }) =>
    Promise.resolve<FailOutcome>(options.failOutcome ?? 'delayed'),
  );
  const promoteDue = vi.fn(() => Promise.resolve(0));
  const reapExpired = vi.fn(() => Promise.resolve(options.reaped ?? []));
  const queue: WorkerQueue = { claim, heartbeat, complete, fail, promoteDue, reapExpired };
  return { queue, claim, heartbeat, complete, fail, promoteDue, reapExpired };
}

const waitFor = async (condition: () => boolean, timeoutMs = 2000): Promise<void> => {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const make = (
  queue: WorkerQueue,
  handlers: HandlerRegistry,
  overrides: { concurrency?: number; heartbeatIntervalMs?: number } = {},
): Worker =>
  new Worker({
    queue,
    handlers,
    logger,
    concurrency: overrides.concurrency ?? 1,
    pollIntervalMs: 10,
    heartbeatIntervalMs: overrides.heartbeatIntervalMs ?? 1000,
    maintenanceIntervalMs: 20,
  });

describe('Worker: running jobs', () => {
  it('runs the matching handler and completes the job with its result', async () => {
    const { queue, complete, fail } = fakeQueue({ jobs: [job('1')] });
    const worker = make(queue, { echo: (j) => Promise.resolve({ got: j.payload }) });
    worker.start();
    await waitFor(() => complete.mock.calls.length === 1);
    await worker.stop();
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ id: '1' }), {
      got: { n: 1 },
    });
    expect(fail).not.toHaveBeenCalled();
  });

  it('survives a claim error and keeps processing', async () => {
    const { queue, complete, claim } = fakeQueue({ jobs: [job('1')] });
    claim.mockRejectedValueOnce(new Error('redis down'));
    const worker = make(queue, { echo: () => Promise.resolve('ok') });
    worker.start();
    await waitFor(() => complete.mock.calls.length === 1);
    await worker.stop();
  });

  it('never exceeds the configured concurrency', async () => {
    const { queue, complete } = fakeQueue({
      jobs: Array.from({ length: 10 }, (_, i) => job(String(i))),
    });
    let running = 0;
    let peak = 0;
    const worker = make(
      queue,
      {
        echo: async () => {
          running++;
          peak = Math.max(peak, running);
          await new Promise((resolve) => setTimeout(resolve, 20));
          running--;
        },
      },
      { concurrency: 3 },
    );
    worker.start();
    await waitFor(() => complete.mock.calls.length === 10);
    await worker.stop();
    expect(peak).toBe(3);
  });

  it('refuses to start twice', async () => {
    const worker = make(fakeQueue().queue, {});
    worker.start();
    expect(() => {
      worker.start();
    }).toThrow(/already started/);
    await worker.stop();
  });
});

describe('Worker: failures, retries and the DLQ', () => {
  it('reports a thrown error as a retryable failure', async () => {
    const { queue, fail, complete } = fakeQueue({ jobs: [job('1')] });
    const worker = make(queue, { echo: () => Promise.reject(new Error('kaput')) });
    worker.start();
    await waitFor(() => fail.mock.calls.length === 1);
    await worker.stop();
    expect(fail).toHaveBeenCalledWith(expect.objectContaining({ id: '1', attempts: 1 }), 'kaput', {
      retryable: true,
    });
    expect(complete).not.toHaveBeenCalled();
  });

  it('sends a NonRetryableError straight to the DLQ (retryable: false)', async () => {
    const { queue, fail } = fakeQueue({ jobs: [job('1')] });
    const worker = make(queue, {
      echo: () => Promise.reject(new NonRetryableError('bad input')),
    });
    worker.start();
    await waitFor(() => fail.mock.calls.length === 1);
    await worker.stop();
    expect(fail).toHaveBeenCalledWith(expect.anything(), 'bad input', { retryable: false });
  });

  it('treats a missing handler as non-retryable: retrying cannot create one', async () => {
    const { queue, fail } = fakeQueue({ jobs: [job('1', 'mystery')] });
    const worker = make(queue, {});
    worker.start();
    await waitFor(() => fail.mock.calls.length === 1);
    await worker.stop();
    expect(fail).toHaveBeenCalledWith(expect.anything(), 'no handler registered for "mystery"', {
      retryable: false,
    });
  });

  it('stringifies non-Error throws', async () => {
    const { queue, fail } = fakeQueue({ jobs: [job('1')] });
    // Rejecting with a non-Error is the point of this test (handlers can throw anything).
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    const worker = make(queue, { echo: () => Promise.reject('just a string') });
    worker.start();
    await waitFor(() => fail.mock.calls.length === 1);
    await worker.stop();
    expect(fail).toHaveBeenCalledWith(expect.anything(), 'just a string', { retryable: true });
  });

  it('keeps working when reporting the failure itself throws', async () => {
    const { queue, fail, complete } = fakeQueue({ jobs: [job('1', 'bad'), job('2', 'good')] });
    fail.mockRejectedValueOnce(new Error('redis down while failing'));
    const worker = make(queue, {
      bad: () => Promise.reject(new Error('x')),
      good: () => Promise.resolve('fine'),
    });
    worker.start();
    await waitFor(() => complete.mock.calls.length === 1);
    await worker.stop();
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ id: '2' }), 'fine');
  });
});

describe('Worker: leases and heartbeats', () => {
  it('heartbeats while a slow job runs, using the job token, and stops afterwards', async () => {
    const { queue, heartbeat, complete } = fakeQueue({ jobs: [job('1')] });
    const worker = make(
      queue,
      {
        echo: () =>
          new Promise((resolve) =>
            setTimeout(() => {
              resolve('done');
            }, 120),
          ),
      },
      { heartbeatIntervalMs: 20 },
    );
    worker.start();
    await waitFor(() => complete.mock.calls.length === 1);
    expect(heartbeat.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(heartbeat).toHaveBeenCalledWith(expect.objectContaining({ id: '1', token: 'token-1' }));

    const after = heartbeat.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(heartbeat.mock.calls.length).toBe(after); // timer was cleared
    await worker.stop();
  });

  it('aborts the handler signal when the heartbeat reports the lease is lost', async () => {
    const { queue, complete } = fakeQueue({
      jobs: [job('1')],
      heartbeat: () => Promise.resolve(false), // someone else owns the job now
      complete: () => Promise.resolve(false), // and our ack is rejected
    });
    let aborted = false;
    const worker = make(
      queue,
      {
        echo: (_job, { signal }) =>
          new Promise((resolve) => {
            signal.addEventListener('abort', () => {
              aborted = true;
              resolve('gave up');
            });
          }),
      },
      { heartbeatIntervalMs: 15 },
    );
    worker.start();
    await waitFor(() => complete.mock.calls.length === 1);
    await worker.stop();
    expect(aborted).toBe(true);
  });

  it('a heartbeat that merely errors does not abort the handler (the lease may still be valid)', async () => {
    const { queue, heartbeat, complete } = fakeQueue({
      jobs: [job('1')],
      heartbeat: () => Promise.reject(new Error('network blip')),
    });
    let signal: AbortSignal | undefined;
    const worker = make(
      queue,
      {
        echo: (_job, ctx) => {
          signal = ctx.signal;
          return new Promise((resolve) =>
            setTimeout(() => {
              resolve('ok');
            }, 80),
          );
        },
      },
      { heartbeatIntervalMs: 15 },
    );
    worker.start();
    await waitFor(() => complete.mock.calls.length === 1);
    await worker.stop();
    expect(heartbeat.mock.calls.length).toBeGreaterThan(1); // kept trying
    expect(signal?.aborted).toBe(false);
  });

  it('survives a rejected ack (lease lost): the result is discarded, not retried or crashed', async () => {
    const { queue, complete, fail } = fakeQueue({
      jobs: [job('1'), job('2')],
      complete: () => Promise.resolve(false),
    });
    const worker = make(queue, { echo: () => Promise.resolve('x') });
    worker.start();
    await waitFor(() => complete.mock.calls.length === 2); // loop continued to job 2
    await worker.stop();
    expect(fail).not.toHaveBeenCalled();
  });

  it('survives a stale failure report', async () => {
    const { queue, fail } = fakeQueue({
      jobs: [job('1'), job('2')],
      failOutcome: 'stale',
    });
    const worker = make(queue, { echo: () => Promise.reject(new Error('x')) });
    worker.start();
    await waitFor(() => fail.mock.calls.length === 2);
    await worker.stop();
  });
});

describe('Worker: maintenance and shutdown', () => {
  it('periodically promotes due retries and reaps expired leases', async () => {
    const { queue, promoteDue, reapExpired } = fakeQueue({
      reaped: [{ id: 'dead-worker-job', outcome: 'requeued' }],
    });
    const worker = make(queue, {});
    worker.start();
    await waitFor(() => promoteDue.mock.calls.length >= 3 && reapExpired.mock.calls.length >= 3);
    await worker.stop();
  });

  it('keeps running maintenance after a sweep fails', async () => {
    const { queue, promoteDue } = fakeQueue();
    promoteDue.mockRejectedValueOnce(new Error('redis down'));
    const worker = make(queue, {});
    worker.start();
    await waitFor(() => promoteDue.mock.calls.length >= 3);
    await worker.stop();
  });

  it('stop() waits for in-flight jobs, keeps heartbeating them, and acknowledges them', async () => {
    const { queue, complete, heartbeat } = fakeQueue({ jobs: [job('1')] });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const worker = make(
      queue,
      { echo: () => gate.then(() => 'done') },
      { heartbeatIntervalMs: 15 },
    );
    worker.start();
    await waitFor(() => worker.inFlight === 1);

    let stopped = false;
    const stopping = worker.stop().then(() => {
      stopped = true;
    });
    const before = heartbeat.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(stopped).toBe(false); // still waiting for the running job
    expect(heartbeat.mock.calls.length).toBeGreaterThan(before); // lease kept alive meanwhile

    release();
    await stopping;
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ id: '1' }), 'done');
  });
});
