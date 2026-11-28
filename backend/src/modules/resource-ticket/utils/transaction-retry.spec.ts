import { Logger } from '@nestjs/common'
import { QueryFailedError } from 'typeorm'

import { isDeadlockOrLockWait, isDuplicateEntry, mysqlErrorCode } from './mysql-errors'
import { withDeadlockRetry } from './transaction-retry'

function driverFailure(code: string, errno: number): QueryFailedError {
  return new QueryFailedError('UPDATE `res_ticket` SET `version` = `version` + 1 WHERE `id` = 1', [], Object.assign(new Error(code), { code, errno }))
}

const deadlock = () => driverFailure('ER_LOCK_DEADLOCK', 1213)
const lockWait = () => driverFailure('ER_LOCK_WAIT_TIMEOUT', 1205)
const noSleep = { sleep: async () => undefined }

describe('死锁与锁等待超时的整笔重试（计划 003 KTD9）', () => {
  let warnings: string[]

  beforeEach(() => {
    warnings = []
    jest.spyOn(Logger.prototype, 'warn').mockImplementation((message: unknown) => {
      warnings.push(String(message))
    })
  })

  afterEach(() => jest.restoreAllMocks())

  it('第一次抛死锁、第二次成功：返回结果，只多执行一次，并记录一条不含数据的 tx.retry', async () => {
    const work = jest.fn<Promise<string>, []>().mockRejectedValueOnce(deadlock()).mockResolvedValueOnce('ok')
    const delays: number[] = []

    const result = await withDeadlockRetry(work, {
      op: 'approve',
      random: () => 0.5,
      sleep: async (ms) => {
        delays.push(ms)
      },
    })

    expect(result).toBe('ok')
    expect(work).toHaveBeenCalledTimes(2)
    // 20 + 0.5 × (100 − 20) = 60
    expect(delays).toEqual([60])
    expect(warnings).toEqual(['event=tx.retry errorCode=ER_LOCK_DEADLOCK delayMs=60 op=approve retry=1 src=TransactionRetry'])
  })

  it('连续三次锁等待超时：重试两次后抛出最后一次的原错误', async () => {
    const errors = [lockWait(), lockWait(), lockWait()]
    const work = jest.fn<Promise<never>, []>()
    for (const error of errors)
      work.mockRejectedValueOnce(error)

    await expect(withDeadlockRetry(work, { op: 'retry', ...noSleep })).rejects.toBe(errors[2])
    expect(work).toHaveBeenCalledTimes(3)
    expect(warnings).toHaveLength(2)
  })

  it('其他错误（唯一键冲突、业务异常）不重试，原样抛出', async () => {
    for (const error of [driverFailure('ER_DUP_ENTRY', 1062), new Error('状态冲突')]) {
      const work = jest.fn<Promise<never>, []>().mockRejectedValueOnce(error)
      await expect(withDeadlockRetry(work, { op: 'submit', ...noSleep })).rejects.toBe(error)
      expect(work).toHaveBeenCalledTimes(1)
    }
    expect(warnings).toEqual([])
  })

  it('退避落在 20–100 毫秒之间', async () => {
    const delays: number[] = []
    for (const value of [0, 0.25, 0.999999]) {
      const work = jest.fn<Promise<string>, []>().mockRejectedValueOnce(deadlock()).mockResolvedValueOnce('ok')
      await withDeadlockRetry(work, {
        op: 'edit',
        random: () => value,
        sleep: async (ms) => {
          delays.push(ms)
        },
      })
    }
    expect(delays).toEqual([20, 40, 100])
  })

  it('错误识别按驱动错误码与 errno 判定，唯一键冲突只认语句级错误', () => {
    expect(isDeadlockOrLockWait(deadlock())).toBe(true)
    expect(isDeadlockOrLockWait(lockWait())).toBe(true)
    expect(isDeadlockOrLockWait(driverFailure('ER_DUP_ENTRY', 1062))).toBe(false)
    expect(isDeadlockOrLockWait(new Error('普通错误'))).toBe(false)
    expect(isDeadlockOrLockWait('not an error')).toBe(false)

    expect(isDuplicateEntry(driverFailure('ER_DUP_ENTRY', 1062))).toBe(true)
    expect(isDuplicateEntry(Object.assign(new Error('x'), { code: 'ER_DUP_ENTRY' }))).toBe(false)

    expect(mysqlErrorCode(deadlock())).toBe('ER_LOCK_DEADLOCK')
    expect(mysqlErrorCode(new Error('x'))).toBeUndefined()
  })
})
