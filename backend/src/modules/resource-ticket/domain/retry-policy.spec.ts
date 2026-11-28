import {
  backoffDelayMs,
  canManualRetry,
  INTERRUPTED_ATTEMPT_LIMIT,
  isFinalJobAttempt,
  remainingAutoAttempts,
  roundLimitOf,
} from './retry-policy'

describe('自动重试判定', () => {
  it('attempts=3 时 attemptsMade 为 0、1 不是最后一次，为 2 是最后一次', () => {
    expect(isFinalJobAttempt(0, 3)).toBe(false)
    expect(isFinalJobAttempt(1, 3)).toBe(false)
    expect(isFinalJobAttempt(2, 3)).toBe(true)
  })

  it('attempts=1（对账补投只剩一次）时第一次就是最后一次', () => {
    expect(isFinalJobAttempt(0, 1)).toBe(true)
  })

  it('指数退避与 bull 4.16.5 公式一致：round((2^attemptsMade - 1) × delay)', () => {
    expect(backoffDelayMs(1, 3000)).toBe(3000)
    expect(backoffDelayMs(2, 3000)).toBe(9000)
    expect(backoffDelayMs(3, 3000)).toBe(21000)
  })

  it('剩余自动尝试次数不为负数', () => {
    expect(remainingAutoAttempts(3, 0)).toBe(3)
    expect(remainingAutoAttempts(3, 2)).toBe(1)
    expect(remainingAutoAttempts(3, 5)).toBe(0)
  })
})

describe('手动重试判定', () => {
  it('轮次小于上限才允许手动重试', () => {
    expect(canManualRetry(1, 3)).toBe(true)
    expect(canManualRetry(2, 3)).toBe(true)
    expect(canManualRetry(3, 3)).toBe(false)
  })

  it('中断次数上限为 3', () => {
    expect(INTERRUPTED_ATTEMPT_LIMIT).toBe(3)
  })
})

describe('有效轮次上限（计划 003 KTD3）', () => {
  it('等于配置上限加轮次额度；额度缺省为 0', () => {
    expect(roundLimitOf(3)).toBe(3)
    expect(roundLimitOf(3, 0)).toBe(3)
    expect(roundLimitOf(3, 1)).toBe(4)
    expect(roundLimitOf(3, 2)).toBe(5)
  })

  it('防御性处理：负数或小数额度不会让上限低于配置值，小数向零取整', () => {
    expect(roundLimitOf(3, -1)).toBe(3)
    expect(roundLimitOf(3, 1.9)).toBe(4)
  })

  it('currentRound=3、maxRounds=3 时，额度为 1 仍可重试，额度为 0 不可', () => {
    expect(canManualRetry(3, roundLimitOf(3, 1))).toBe(true)
    expect(canManualRetry(3, roundLimitOf(3, 0))).toBe(false)
    expect(canManualRetry(4, roundLimitOf(3, 1))).toBe(false)
  })
})
