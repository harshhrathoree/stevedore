import type { Redis } from 'ioredis';

/**
 * Each script is executed by Redis as ONE indivisible step: no other command from
 * any client can run in the middle. That is what makes check-then-act and
 * multi-step updates safe without locks.
 *
 * Time comes from the Redis server clock (TIME), not from workers, so machines
 * with skewed clocks cannot disagree about when something happened.
 */
const NOW = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
`;

// KEYS[1]=job hash  KEYS[2]=waiting list
// ARGV: 1=id 2=queue 3=name 4=payload(json)
const ENQUEUE = `${NOW}
redis.call('HSET', KEYS[1],
  'id', ARGV[1], 'queue', ARGV[2], 'name', ARGV[3], 'payload', ARGV[4],
  'status', 'waiting', 'attempts', '0', 'createdAt', now)
redis.call('LPUSH', KEYS[2], ARGV[1])
return redis.call('HGETALL', KEYS[1])
`;

// KEYS[1]=waiting list  KEYS[2]=active set
// ARGV: 1=job key prefix
// Take the oldest waiting id, mark it active and count the attempt - all or nothing.
// A worker crashing "between pop and mark" is impossible: there is no between.
const CLAIM = `${NOW}
local id = redis.call('RPOP', KEYS[1])
if not id then return nil end
local jobKey = ARGV[1] .. id
redis.call('HSET', jobKey, 'status', 'active', 'startedAt', now)
redis.call('HINCRBY', jobKey, 'attempts', 1)
redis.call('SADD', KEYS[2], id)
return redis.call('HGETALL', jobKey)
`;

// KEYS[1]=job hash  KEYS[2]=active set
// ARGV: 1=id 2=final status 3=field to store ('result' or 'error') 4=its value 5=retention seconds
// Only an ACTIVE job may be finished. A late or duplicate ack finds a different
// status and returns 0 instead of corrupting the job.
const FINISH = `${NOW}
if redis.call('HGET', KEYS[1], 'status') ~= 'active' then return 0 end
redis.call('SREM', KEYS[2], ARGV[1])
redis.call('HSET', KEYS[1], 'status', ARGV[2], 'finishedAt', now, ARGV[3], ARGV[4])
redis.call('EXPIRE', KEYS[1], ARGV[5])
return 1
`;

/** The commands we register on a connection. ioredis passes KEYS first, then ARGV. */
export interface ScriptCommands {
  stevedoreEnqueue(
    jobKey: string,
    waitingKey: string,
    id: string,
    queue: string,
    name: string,
    payload: string,
  ): Promise<string[]>;
  stevedoreClaim(
    waitingKey: string,
    activeKey: string,
    jobPrefix: string,
  ): Promise<string[] | null>;
  stevedoreFinish(
    jobKey: string,
    activeKey: string,
    id: string,
    status: string,
    field: string,
    value: string,
    retentionSeconds: number,
  ): Promise<number>;
}

const registered = new WeakSet<Redis>();

/**
 * Registers the scripts once per connection. ioredis then calls them with EVALSHA
 * (sends a 40-char hash instead of the whole script) and transparently falls back
 * to EVAL if Redis has not cached the script yet (e.g. after a restart).
 */
export function getScripts(redis: Redis): ScriptCommands {
  if (!registered.has(redis)) {
    redis.defineCommand('stevedoreEnqueue', { numberOfKeys: 2, lua: ENQUEUE });
    redis.defineCommand('stevedoreClaim', { numberOfKeys: 2, lua: CLAIM });
    redis.defineCommand('stevedoreFinish', { numberOfKeys: 2, lua: FINISH });
    registered.add(redis);
  }
  return redis as unknown as ScriptCommands;
}
