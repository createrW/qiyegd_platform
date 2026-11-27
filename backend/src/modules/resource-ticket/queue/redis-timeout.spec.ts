import { RedisOpTimeoutError, withRedisTimeout } from './redis-timeout'

describe('等待上限包装 withRedisTimeout（计划 002 KTD3）', () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  it('上限内完成时原样返回结果，并清理定时器', async () => {
    jest.useFakeTimers()
    const result = withRedisTimeout('getJob(1)', 1000, async () => 'job-1')

    await expect(result).resolves.toBe('job-1')
    expect(jest.getTimerCount()).toBe(0)
  })

  it('上限内失败时原样抛出原错误，并清理定时器', async () => {
    jest.useFakeTimers()
    const result = withRedisTimeout('add(1)', 1000, async () => {
      throw new Error('NOPERM this user has no permissions to run the evalsha command')
    })

    await expect(result).rejects.toThrow('NOPERM')
    expect(jest.getTimerCount()).toBe(0)
  })

  it('永不返回时在上限到达后抛出 RedisOpTimeoutError，消息含操作名与上限', async () => {
    jest.useFakeTimers()
    const result = withRedisTimeout('ensureRequeued(7)', 3000, () => new Promise<never>(() => {}))
    const settled = expect(result).rejects.toThrow(RedisOpTimeoutError)

    jest.advanceTimersByTime(2999)
    await Promise.resolve()
    jest.advanceTimersByTime(1)

    await settled
    await expect(result).rejects.toMatchObject({ operation: 'ensureRequeued(7)', timeoutMs: 3000 })
    await expect(result).rejects.toThrow('ensureRequeued(7) 超过等待上限 3000ms')
  })

  it('同步抛错的操作同样以拒绝的形式返回', async () => {
    const result = withRedisTimeout('getJob(2)', 1000, () => {
      throw new Error('同步失败')
    })

    await expect(result).rejects.toThrow('同步失败')
  })

  it('被放弃的操作迟到拒绝时，不产生未处理的拒绝', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      let rejectLate: (error: Error) => void = () => {}
      const result = withRedisTimeout('add(3)', 20, () => new Promise<never>((_, reject) => {
        rejectLate = reject
      }))
      await expect(result).rejects.toThrow(RedisOpTimeoutError)

      rejectLate(new Error('迟到的连接错误'))
      await new Promise(resolve => setImmediate(resolve))
      expect(unhandled).toEqual([])
    }
    finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
