import { describe, expect, it } from 'vitest';
import { queueKeys, queueNameSchema } from './keys.js';

describe('queueKeys', () => {
  it('puts the queue name inside a hash tag so all keys share one cluster slot', () => {
    const keys = queueKeys('emails');
    expect(keys.waiting).toBe('stevedore:{emails}:waiting');
    expect(keys.active).toBe('stevedore:{emails}:active');
    expect(keys.delayed).toBe('stevedore:{emails}:delayed');
    expect(keys.dead).toBe('stevedore:{emails}:dead');
    expect(keys.jobPrefix).toBe('stevedore:{emails}:job:');
  });
});

describe('queueNameSchema', () => {
  it.each(['default', 'a', 'my-queue_1'])('accepts %s', (name) => {
    expect(queueNameSchema.safeParse(name).success).toBe(true);
  });

  it.each(['', 'a:b', 'a{b}', 'has space', 'x'.repeat(65)])('rejects %j', (name) => {
    expect(queueNameSchema.safeParse(name).success).toBe(false);
  });
});
