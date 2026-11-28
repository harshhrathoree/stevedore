import type { FastifyPluginCallback } from 'fastify';
import { z } from 'zod';
import type { Queue } from '@stevedore/queue-core';

interface JobRoutesOptions {
  queue: Queue;
}

const enqueueBody = z.object({
  name: z.string().min(1).max(100),
  payload: z.json().default({}),
});

const idParams = z.object({ id: z.uuid() });

/**
 * Routes parse input with Zod and hand the typed result to the queue.
 * A ZodError thrown here is turned into a 400 by the central error handler in app.ts.
 */
export const jobRoutes: FastifyPluginCallback<JobRoutesOptions> = (app, opts, done) => {
  app.post('/jobs', async (req, reply) => {
    const { name, payload } = enqueueBody.parse(req.body);
    const job = await opts.queue.enqueue(name, payload);
    return reply.code(202).send(job); // 202 Accepted: queued, not yet processed
  });

  app.get('/jobs/:id', async (req, reply) => {
    const { id } = idParams.parse(req.params);
    const job = await opts.queue.getJob(id);
    if (!job) return reply.code(404).send({ error: 'not_found', message: 'job not found' });
    return job;
  });

  app.get('/queue/stats', async () => ({ queue: opts.queue.name, ...(await opts.queue.stats()) }));

  done();
};
