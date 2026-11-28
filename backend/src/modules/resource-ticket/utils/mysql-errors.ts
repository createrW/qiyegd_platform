import { QueryFailedError } from 'typeorm'

interface DriverError {
  code?: unknown
  errno?: unknown
  /** mysql2 在连接已不可用时把错误标为 fatal */
  fatal?: unknown
}

/** 连接层的错误码：连接断开、被拒、超时、连接数耗尽或服务端关闭 */
const CONNECTION_ERROR_CODES = new Set([
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_SEQUENCE_TIMEOUT',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ER_CON_COUNT_ERROR',
  'ER_SERVER_SHUTDOWN',
])

/** TypeORM 把语句级的驱动错误包在 QueryFailedError.driverError 里；连接层的错误则直接以驱动错误抛出 */
function driverErrorOf(error: unknown): DriverError | undefined {
  if (error instanceof QueryFailedError)
    return (error as QueryFailedError & { driverError?: DriverError }).driverError
  if (error instanceof Error)
    return error as DriverError
  return undefined
}

/** mysql2 驱动的错误码（如 ER_LOCK_DEADLOCK），取不到时为 undefined；只用于日志与分类 */
export function mysqlErrorCode(error: unknown): string | undefined {
  const code = driverErrorOf(error)?.code
  return typeof code === 'string' && code !== '' ? code : undefined
}

/** 唯一约束冲突（mysql2 驱动的 ER_DUP_ENTRY）：并发插入同一业务键时用于回读已有行 */
export function isDuplicateEntry(error: unknown): boolean {
  return error instanceof QueryFailedError && mysqlErrorCode(error) === 'ER_DUP_ENTRY'
}

/**
 * InnoDB 死锁（1213）或锁等待超时（1205）。TypeORM 的事务在抛出前已整笔回滚，
 * 所以对没有外部副作用的事务，整笔重试是安全的（计划 003 KTD9）。
 */
export function isDeadlockOrLockWait(error: unknown): boolean {
  const driver = driverErrorOf(error)
  if (!driver)
    return false
  return driver.errno === 1213 || driver.errno === 1205 || driver.code === 'ER_LOCK_DEADLOCK' || driver.code === 'ER_LOCK_WAIT_TIMEOUT'
}

/**
 * 数据库连接类错误（计划 003 KTD8）：问题在基础设施而不在某一行，逐行继续只会重复失败，
 * 对账器遇到它结束本次扫描且不计数，避免把健康的轮次计入暂停。
 */
export function isConnectionError(error: unknown): boolean {
  const driver = driverErrorOf(error)
  if (!driver)
    return false
  return driver.fatal === true || (typeof driver.code === 'string' && CONNECTION_ERROR_CODES.has(driver.code))
}
