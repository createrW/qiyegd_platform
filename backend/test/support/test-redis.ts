/**
 * 集成测试 Redis 辅助：使用独立的 Redis DB 与队列前缀，不触碰开发环境的队列与权限缓存。
 */
import Redis from 'ioredis'

export const TEST_REDIS_DB = 5
export const TEST_QUEUE_PREFIX = 'res:provision:test'

export function testRedisOptions() {
  return {
    host: process.env.QY_REDIS_HOST || 'redis',
    port: Number(process.env.QY_REDIS_PORT || 6379),
    password: process.env.QY_REDIS_PASSWORD,
    db: TEST_REDIS_DB,
  }
}

export function openTestRedis(): Redis {
  return new Redis(testRedisOptions())
}

export async function flushTestRedis(redis: Redis): Promise<void> {
  await redis.flushdb()
}
