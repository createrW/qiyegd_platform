import Redis from 'ioredis'

let client: Redis | null = null

/** 与 api 相同的 Redis 库（db 0）：只用于读取登录验证码答案 */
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

export function closeRedis(): void {
  client?.disconnect()
  client = null
}
