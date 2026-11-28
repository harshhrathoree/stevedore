import { describe, expect, it, vi } from 'vitest';
import type { Job } from '@stevedore/queue-core';
import { createLogger } from '@stevedore/shared';
import { Worker, type HandlerRegistry, type WorkerQueue } from './worker.js';

const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' }, 'test');

const job = (id: string, name = 'echo'): Job => ({
  id,
  queue: 'q',
  name,
  payload: { n: 1 },
  status: 'active',
  attempts: 1,
  createdAt: 0,
});

/** A fake queue that serves a fixed list of jobs, then reports empty. */
function fakeQueue(jobs: Job[]) {
  const pending = [...jobs];
  const claim = vi.fn(() => Promise.resolve(pending.shift() ?? null));
  const complete = vi.fn((_id: string, _result?: unknown) => Promise.resolve(true));
  const fail = vi.fn((_id: string, _error: string) => Promise.resolve(true));
  const queue: WorkerQueue = { claim, complete, fail };
  return { queue, claim, complete, fail };
}

const waitFor = async (condition: () => boolean, timeoutMs = 2000): Promise<void> => {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

const make = (queue: WorkerQueue, handlers: HandlerRegistry, concurrency = 1): Worker =>
  new Worker({ queue, handlers, logger, concurrency, pollIntervalMs: 10 });

describe('Worker', () => {
  it('runs the matching handler and completes the job with its result', async () => {
    const { queue, complete, fail } = fakeQueue([job('1')]);
    const worker = make(queue, { echo: (j) => Promise.resolve({ got: j.payload }) });
    worker.start();
    await waitFor(() => complete.mock.calls.length === 1);
    await worker.stop();
    expect(complete).toHaveBeenCalledWith('1', { got: { n: 1 } });
    expect(fail).not.toHaveBeenCalled();
  });

  it('fails the job with the error message when the handler throws', async () => {
    const { queue, complete, fail } = fakeQueue([job('1')]);
    const worker = make(queue, { echo: () => Promise.reject(new Error('kaput')) });
    worker.start();
    await waitFor(() => fail.mock.calls.length === 1);
    await worker.stop();
    expect(fail).toHaveBeenCalledWith('1', 'kaput');
    expect(complete).not.toHaveBeenCalled();
  });

  it('fails a job whose name has no registered handler', async () => {
    const { queue, fail } = fakeQueue([job('1', 'mystery')]);
    const worker = make(queue, {});
    worker.start();
    await waitFor(() => fail.mock.calls.length === 1);
    await worker.stop();
    expect(fail).toHaveBeenCalledWith('1', 'no handler registered for "mystery"');
  });

  it('survives a claim error and keeps processing', async () => {
    const { queue, complete, claim } = fakeQueue([job('1')]);
    claim.mockRejectedValueOnce(new Error('redis down'));
    const worker = make(queue, { echo: () => Promise.resolve('ok') });
    worker.start();
    await waitFor(() => complete.mock.calls.length === 1);
    await worker.stop();
  });

  it('never exceeds the configured concurrency', async () => {
    const { queue, complete } = fakeQueue(Array.from({ length: 10 }, (_, i) => job(String(i))));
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
      3,
    );
    worker.start();
    await waitFor(() => complete.mock.calls.length === 10);
    await worker.stop();
    expect(peak).toBe(3);
  });

  it('stop() waits for in-flight jobs and acknowledges them', async () => {
    const { queue, complete } = fakeQueue([job('1')]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const worker = make(queue, { echo: () => gate.then(() => 'done') });
    worker.start();
    await waitFor(() => worker.inFlight === 1);

    let stopped = false;
    const stopping = worker.stop().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stopped).toBe(false); // still waiting for the running job

    release();
    await stopping;
    expect(complete).toHaveBeenCalledWith('1', 'done');
  });

  it('refuses to start twice', async () => {
    const worker = make(fakeQueue([]).queue, {});
    worker.start();
    expect(() => {
      worker.start();
    }).toThrow(/already started/);
    await worker.stop();
  });
});
