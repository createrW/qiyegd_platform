import { QueryFailedError } from 'typeorm'

/** 唯一约束冲突（mysql2 驱动的 ER_DUP_ENTRY）：并发插入同一业务键时用于回读已有行 */
export function isDuplicateEntry(error: unknown): boolean {
  if (!(error instanceof QueryFailedError))
    return false
  const driverError = (error as QueryFailedError & { driverError?: { code?: string } }).driverError
  return driverError?.code === 'ER_DUP_ENTRY'
}
