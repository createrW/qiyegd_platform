/**
 * Redis 操作的等待上限（计划 002 KTD3）。bull 普通客户端沿用 ioredis 默认值：没有命令超时，连接断开时命令进入离线队列，
 * Redis 挂起时命令会无限期等待。因此有界性由调用点提供，而不是改连接选项（阻塞型客户端不能加命令超时）。
 */

/** 等待超过上限：调用方放弃等待；底层命令不会被取消，可能在之后迟到成功 */
export class RedisOpTimeoutError extends Error {
  constructor(readonly operation: string, readonly timeoutMs: number) {
    super(`Redis 操作 ${operation} 超过等待上限 ${timeoutMs}ms，已放弃等待`)
    this.name = 'RedisOpTimeoutError'
  }
}

/**
 * 给一次 Redis 操作（可含多次往返）加等待上限：上限内完成或失败时原样返回或抛出，到达上限以 RedisOpTimeoutError 拒绝。
 * 被放弃的原操作挂上空处理器，迟到的拒绝不会成为未处理的拒绝。
 */
export function withRedisTimeout<T>(operation: string, timeoutMs: number, run: () => Promise<T>): Promise<T> {
  const pending = (async () => run())()
  pending.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RedisOpTimeoutError(operation, timeoutMs)), timeoutMs)
  })
  return Promise.race([pending, timeout]).finally(() => clearTimeout(timer))
}
