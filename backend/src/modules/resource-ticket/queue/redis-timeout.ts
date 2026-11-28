/**
 * Redis 操作的等待上限（计划 002 KTD3）。bull 普通客户端沿用 ioredis 默认值：没有命令超时，连接断开时命令进入离线队列，
 * Redis 挂起时命令会无限期等待。因此有界性由调用点提供，而不是改连接选项（阻塞型客户端不能加命令超时）。
 *
 * 队列服务里每次 Redis 操作的失败都以 RedisOpError 抛出（计划 003 KTD8）：超过等待上限是 RedisOpTimeoutError，
 * 上限内失败（连接断开、命令出错）是 RedisOpFailedError。对账器遇到任意一种都结束本次扫描且不计数。
 */

/** 一次 Redis 操作失败（超时或非超时） */
export class RedisOpError extends Error {
  constructor(readonly operation: string, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'RedisOpError'
  }
}

/** 等待超过上限：调用方放弃等待；底层命令不会被取消，可能在之后迟到成功 */
export class RedisOpTimeoutError extends RedisOpError {
  constructor(operation: string, readonly timeoutMs: number) {
    super(operation, `Redis 操作 ${operation} 超过等待上限 ${timeoutMs}ms，已放弃等待`)
    this.name = 'RedisOpTimeoutError'
  }
}

/** 上限内失败：原错误保留在 cause 中 */
export class RedisOpFailedError extends RedisOpError {
  constructor(operation: string, cause: unknown) {
    super(operation, `Redis 操作 ${operation} 失败：${(cause as Error)?.message ?? String(cause)}`, { cause })
    this.name = 'RedisOpFailedError'
  }
}

/**
 * 给一次 Redis 操作（可含多次往返）加等待上限：上限内完成时原样返回，上限内失败时以 RedisOpFailedError 抛出，
 * 到达上限以 RedisOpTimeoutError 拒绝。被放弃的原操作挂上空处理器，迟到的拒绝不会成为未处理的拒绝。
 */
export function withRedisTimeout<T>(operation: string, timeoutMs: number, run: () => Promise<T>): Promise<T> {
  const pending = (async () => run())().catch((error: unknown) => {
    throw error instanceof RedisOpError ? error : new RedisOpFailedError(operation, error)
  })
  pending.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new RedisOpTimeoutError(operation, timeoutMs)), timeoutMs)
  })
  return Promise.race([pending, timeout]).finally(() => clearTimeout(timer))
}
