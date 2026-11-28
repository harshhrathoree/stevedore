import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import type { Job, Queue } from '@stevedore/queue-core';

interface JobRoutesOptions {
  queue: Queue;
}

const enqueueBody = z.object({
  name: z.string().min(1).max(100),
  payload: z.json().default({}),
  // Per-job override of the default total tries. Capped so a client cannot request
  // millions of retries.
  maxAttempts: z.number().int().min(1).max(20).optional(),
});

const idParams = z.object({ id: z.uuid() });
const deadQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) });

/**
 * The fencing token is a worker-only credential: anyone holding it could finish or fail
 * the job. It must never appear in an API response.
 */
function publicJob(job: Job): Omit<Job, 'token'> {
  const copy = { ...job };
  delete copy.token;
  return copy;
}

/**
 * Routes parse input with Zod and hand the typed result to the queue.
 * A ZodError thrown here is turned into a 400 by the central error handler in app.ts.
 */
export const jobRoutes: FastifyPluginCallback<JobRoutesOptions> = (app, opts, done) => {
  app.post('/jobs', async (req, reply) => {
    const { name, payload, maxAttempts } = enqueueBody.parse(req.body);
    const job = await opts.queue.enqueue(
      name,
      payload,
      maxAttempts === undefined ? {} : { maxAttempts },
    );
    return reply.code(202).send(job); // 202 Accepted: queued, not yet processed
  });

  app.get('/jobs/:id', async (req, reply) => {
    const { id } = idParams.parse(req.params);
    const job = await opts.queue.getJob(id);
    if (!job) return reply.code(404).send({ error: 'not_found', message: 'job not found' });
    return publicJob(job);
  });

  app.get('/queue/stats', async () => ({ queue: opts.queue.name, ...(await opts.queue.stats()) }));

  // ---- Dead-letter queue: jobs that exhausted their attempts ----

  app.get('/dead', async (req) => {
    const { limit } = deadQuery.parse(req.query);
    const jobs = await opts.queue.listDead(limit);
    return { count: jobs.length, jobs: jobs.map(publicJob) };
  });

  // POST because it changes state; the id in the path makes it a precise, idempotent target.
  app.post('/dead/:id/replay', async (req, reply) => {
    const { id } = idParams.parse(req.params);
    if (!(await opts.queue.replay(id))) {
      return reply
        .code(404)
        .send({ error: 'not_found', message: 'job is not in the dead-letter queue' });
    }
    return reply.code(202).send({ id, status: 'waiting' });
  });

  app.delete('/dead/:id', async (req, reply) => {
    const { id } = idParams.parse(req.params);
    if (!(await opts.queue.purge(id))) {
      return reply
        .code(404)
        .send({ error: 'not_found', message: 'job is not in the dead-letter queue' });
    }
    return reply.code(204).send();
  });

  done();
};
