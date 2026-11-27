import Redis from 'ioredis'

let client: Redis | null = null

/** 与 api 相同的 Redis 库（db 0）：读取登录验证码答案，以及暂停与恢复开通队列 */
function redis(): Redis {
  client ??= new Redis({
    host: process.env.QY_REDIS_HOST ?? 'redis',
    port: Number(process.env.QY_REDIS_PORT ?? 6379),
    password: process.env.QY_REDIS_PASSWORD,
    db: 0,
  })
  return client
}

export async function captchaAnswer(captchaId: string): Promise<string> {
  const answer = await redis().get(`captcha:img:${captchaId}`)
  if (!answer)
    throw new Error(`Redis 中没有验证码 ${captchaId} 的答案`)
  return answer
}

const PROVISION_QUEUE_KEY = `${process.env.RES_QUEUE_PREFIX || 'res:provision'}:res-provision`

/** 与 bull 4.16 的 pause-5.lua 等价（E2E 包不依赖 bull）：全局暂停后新任务进入 paused 列表，worker 不会取走；恢复时移回 wait */
const PAUSE_SCRIPT = `
if redis.call("EXISTS", KEYS[1]) == 1 then
  redis.call("RENAME", KEYS[1], KEYS[2])
end
if ARGV[1] == "paused" then
  redis.call("SET", KEYS[3], 1)
  redis.call("HSET", KEYS[5], "paused", 1)
else
  redis.call("DEL", KEYS[3])
  redis.call("HDEL", KEYS[5], "paused")
end
redis.call("PUBLISH", KEYS[4], ARGV[1])
`

async function setProvisionQueuePaused(paused: boolean): Promise<void> {
  const [source, target, event] = paused ? ['wait', 'paused', 'paused'] : ['paused', 'wait', 'resumed']
  const key = (name: string) => `${PROVISION_QUEUE_KEY}:${name}`
  await redis().eval(PAUSE_SCRIPT, 5, key(source), key(target), key('meta-paused'), key(event), key('meta'), event)
}

/** 全局暂停开通队列：已审批的工单稳定停在“开通中”（轮次已排队、尚未开始尝试），直到调用 resumeProvisionQueue */
export function pauseProvisionQueue(): Promise<void> {
  return setProvisionQueuePaused(true)
}

/** 恢复开通队列（幂等） */
export function resumeProvisionQueue(): Promise<void> {
  return setProvisionQueuePaused(false)
}

export function closeRedis(): void {
  client?.disconnect()
  client = null
}
