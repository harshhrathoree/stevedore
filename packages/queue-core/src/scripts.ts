import type { Redis } from 'ioredis';

/**
 * Each script is executed by Redis as ONE indivisible step: no other command from
 * any client can run in the middle. That is what makes check-then-act and
 * multi-step updates safe without locks.
 *
 * Time comes from the Redis server clock (TIME), not from workers, so machines
 * with skewed clocks cannot disagree about when a lease expired.
 *
 * NOTE on keys: scripts that touch many jobs (promote, reap, claim) build job keys
 * from a prefix passed in ARGV, which Redis Cluster does not strictly allow. It is
 * correct here because the `{queue}` hash tag puts every key of a queue in one slot.
 */
const NOW = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
`;

/**
 * "Is this caller still the owner?" - the fencing check shared by heartbeat,
 * complete and fail. The job must be active AND carry the caller's token.
 * After a reap or a re-claim the token is different (or gone), so a zombie
 * worker's late call is rejected here and cannot overwrite newer state.
 */
const OWNER_CHECK = (jobKey: string, token: string): string => `
if redis.call('HGET', ${jobKey}, 'status') ~= 'active' then return 0 end
if redis.call('HGET', ${jobKey}, 'token') ~= ${token} then return 0 end
`;

// KEYS[1]=job hash  KEYS[2]=waiting list
// ARGV: 1=id 2=queue 3=name 4=payload(json) 5=maxAttempts
const ENQUEUE = `${NOW}
redis.call('HSET', KEYS[1],
  'id', ARGV[1], 'queue', ARGV[2], 'name', ARGV[3], 'payload', ARGV[4],
  'status', 'waiting', 'attempts', '0', 'maxAttempts', ARGV[5], 'createdAt', now)
redis.call('LPUSH', KEYS[2], ARGV[1])
return redis.call('HGETALL', KEYS[1])
`;

// KEYS[1]=delayed zset  KEYS[2]=waiting list
// ARGV: 1=job key prefix  2=max jobs to move
// Moves retries whose wait is over back to the waiting list. Returns how many moved.
const PROMOTE = `${NOW}
local ids = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', now, 'LIMIT', 0, ARGV[2])
for _, id in ipairs(ids) do
  redis.call('ZREM', KEYS[1], id)
  local jobKey = ARGV[1] .. id
  redis.call('HSET', jobKey, 'status', 'waiting')
  redis.call('HDEL', jobKey, 'nextRunAt')
  redis.call('LPUSH', KEYS[2], id)
end
return #ids
`;

// KEYS[1]=waiting list  KEYS[2]=active zset (id -> lease deadline)
// ARGV: 1=job key prefix  2=lease ms  3=fresh fencing token
// Take the oldest waiting id and lease it - all or nothing.
const CLAIM = `${NOW}
local id = redis.call('RPOP', KEYS[1])
if not id then return nil end
local jobKey = ARGV[1] .. id
local deadline = now + tonumber(ARGV[2])
redis.call('HSET', jobKey, 'status', 'active', 'startedAt', now,
  'leaseExpiresAt', deadline, 'token', ARGV[3])
redis.call('HINCRBY', jobKey, 'attempts', 1)
redis.call('ZADD', KEYS[2], deadline, id)
return redis.call('HGETALL', jobKey)
`;

// KEYS[1]=job hash  KEYS[2]=active zset
// ARGV: 1=id  2=token  3=lease ms
// Pushes the lease deadline forward. Returns 0 if the caller no longer owns the job.
const HEARTBEAT = `${NOW}
${OWNER_CHECK('KEYS[1]', 'ARGV[2]')}
local deadline = now + tonumber(ARGV[3])
redis.call('ZADD', KEYS[2], deadline, ARGV[1])
redis.call('HSET', KEYS[1], 'leaseExpiresAt', deadline)
return 1
`;

// KEYS[1]=job hash  KEYS[2]=active zset
// ARGV: 1=id  2=token  3=result(json)  4=retention seconds
const COMPLETE = `${NOW}
${OWNER_CHECK('KEYS[1]', 'ARGV[2]')}
redis.call('ZREM', KEYS[2], ARGV[1])
redis.call('HSET', KEYS[1], 'status', 'completed', 'finishedAt', now, 'result', ARGV[3])
redis.call('HDEL', KEYS[1], 'token', 'leaseExpiresAt', 'error')
redis.call('EXPIRE', KEYS[1], ARGV[4])
return 1
`;

// KEYS[1]=job hash  KEYS[2]=active zset  KEYS[3]=delayed zset  KEYS[4]=dead zset
// ARGV: 1=id  2=token  3=error message  4=retry delay ms  5=retryable ('1' or '0')
// Either schedules a retry ('delayed') or buries the job in the DLQ ('dead'),
// depending on attempts left and whether the failure is retryable at all.
const FAIL = `${NOW}
${OWNER_CHECK('KEYS[1]', 'ARGV[2]')}
local attempts = tonumber(redis.call('HGET', KEYS[1], 'attempts'))
local maxAttempts = tonumber(redis.call('HGET', KEYS[1], 'maxAttempts'))
redis.call('ZREM', KEYS[2], ARGV[1])
redis.call('HDEL', KEYS[1], 'token', 'leaseExpiresAt')
redis.call('HSET', KEYS[1], 'error', ARGV[3])
if ARGV[5] == '0' or attempts >= maxAttempts then
  redis.call('HSET', KEYS[1], 'status', 'dead', 'finishedAt', now)
  redis.call('ZADD', KEYS[4], now, ARGV[1])
  return 'dead'
end
local due = now + tonumber(ARGV[4])
redis.call('HSET', KEYS[1], 'status', 'delayed', 'nextRunAt', due)
redis.call('ZADD', KEYS[3], due, ARGV[1])
return 'delayed'
`;

// KEYS[1]=active zset  KEYS[2]=waiting list  KEYS[3]=dead zset
// ARGV: 1=job key prefix  2=max jobs to reap
// Finds jobs whose lease deadline has passed (their worker is presumed dead) and
// either re-queues them or, if their attempts are used up, buries them.
// Returns a flat array [id1, outcome1, id2, outcome2, ...].
// ZREM happens inside the script, so when several reapers run at once each expired
// job is handled by exactly one of them.
const REAP = `${NOW}
local ids = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', now, 'LIMIT', 0, ARGV[2])
local out = {}
for _, id in ipairs(ids) do
  redis.call('ZREM', KEYS[1], id)
  local jobKey = ARGV[1] .. id
  if redis.call('HGET', jobKey, 'status') == 'active' then
    local attempts = tonumber(redis.call('HGET', jobKey, 'attempts'))
    local maxAttempts = tonumber(redis.call('HGET', jobKey, 'maxAttempts'))
    redis.call('HDEL', jobKey, 'token', 'leaseExpiresAt')
    redis.call('HSET', jobKey, 'error', 'lease expired: worker presumed dead')
    local outcome
    if attempts >= maxAttempts then
      redis.call('HSET', jobKey, 'status', 'dead', 'finishedAt', now)
      redis.call('ZADD', KEYS[3], now, id)
      outcome = 'dead'
    else
      redis.call('HSET', jobKey, 'status', 'waiting')
      redis.call('RPUSH', KEYS[2], id)
      outcome = 'requeued'
    end
    out[#out + 1] = id
    out[#out + 1] = outcome
  end
end
return out
`;

// KEYS[1]=job hash  KEYS[2]=dead zset  KEYS[3]=waiting list
// ARGV: 1=id
// DLQ -> waiting with a fresh attempt budget. Returns 0 if the job is not in the DLQ.
const REPLAY = `
if redis.call('ZREM', KEYS[2], ARGV[1]) == 0 then return 0 end
redis.call('HSET', KEYS[1], 'status', 'waiting', 'attempts', '0')
redis.call('HDEL', KEYS[1], 'finishedAt', 'error', 'nextRunAt', 'token', 'leaseExpiresAt')
redis.call('LPUSH', KEYS[3], ARGV[1])
return 1
`;

// KEYS[1]=job hash  KEYS[2]=dead zset
// ARGV: 1=id
// Permanently deletes a dead job. Returns 0 if the job is not in the DLQ.
const PURGE = `
if redis.call('ZREM', KEYS[2], ARGV[1]) == 0 then return 0 end
redis.call('DEL', KEYS[1])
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
    maxAttempts: number,
  ): Promise<string[]>;
  stevedorePromote(
    delayedKey: string,
    waitingKey: string,
    jobPrefix: string,
    limit: number,
  ): Promise<number>;
  stevedoreClaim(
    waitingKey: string,
    activeKey: string,
    jobPrefix: string,
    leaseMs: number,
    token: string,
  ): Promise<string[] | null>;
  stevedoreHeartbeat(
    jobKey: string,
    activeKey: string,
    id: string,
    token: string,
    leaseMs: number,
  ): Promise<number>;
  stevedoreComplete(
    jobKey: string,
    activeKey: string,
    id: string,
    token: string,
    resultJson: string,
    retentionSeconds: number,
  ): Promise<number>;
  stevedoreFail(
    jobKey: string,
    activeKey: string,
    delayedKey: string,
    deadKey: string,
    id: string,
    token: string,
    error: string,
    retryDelayMs: number,
    retryable: '1' | '0',
  ): Promise<string | number>;
  stevedoreReap(
    activeKey: string,
    waitingKey: string,
    deadKey: string,
    jobPrefix: string,
    limit: number,
  ): Promise<string[]>;
  stevedoreReplay(jobKey: string, deadKey: string, waitingKey: string, id: string): Promise<number>;
  stevedorePurge(jobKey: string, deadKey: string, id: string): Promise<number>;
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
    redis.defineCommand('stevedorePromote', { numberOfKeys: 2, lua: PROMOTE });
    redis.defineCommand('stevedoreClaim', { numberOfKeys: 2, lua: CLAIM });
    redis.defineCommand('stevedoreHeartbeat', { numberOfKeys: 2, lua: HEARTBEAT });
    redis.defineCommand('stevedoreComplete', { numberOfKeys: 2, lua: COMPLETE });
    redis.defineCommand('stevedoreFail', { numberOfKeys: 4, lua: FAIL });
    redis.defineCommand('stevedoreReap', { numberOfKeys: 3, lua: REAP });
    redis.defineCommand('stevedoreReplay', { numberOfKeys: 3, lua: REPLAY });
    redis.defineCommand('stevedorePurge', { numberOfKeys: 2, lua: PURGE });
    registered.add(redis);
  }
  return redis as unknown as ScriptCommands;
}
