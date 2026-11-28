import { RedisOpError, RedisOpFailedError, RedisOpTimeoutError, withRedisTimeout } from './redis-timeout'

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

  it('上限内失败时以 RedisOpFailedError 抛出（计划 003 KTD8），原错误保留在 cause 中，并清理定时器', async () => {
    jest.useFakeTimers()
    const original = new Error('NOPERM this user has no permissions to run the evalsha command')
    const result = withRedisTimeout('add(1)', 1000, async () => {
      throw original
    })

    const error = await result.then(() => null, (caught: unknown) => caught)
    expect(error).toBeInstanceOf(RedisOpFailedError)
    expect(error).toBeInstanceOf(RedisOpError)
    expect(error).not.toBeInstanceOf(RedisOpTimeoutError)
    expect(error).toMatchObject({ operation: 'add(1)', cause: original })
    expect((error as Error).message).toContain('NOPERM')
    expect(jest.getTimerCount()).toBe(0)
  })

  it('超时错误同样属于 RedisOpError，调用方可以统一处理、也可以区分超时与非超时', () => {
    const timeout = new RedisOpTimeoutError('getJob(1)', 3000)
    expect(timeout).toBeInstanceOf(RedisOpError)
    expect(timeout).not.toBeInstanceOf(RedisOpFailedError)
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

  it('同步抛错的操作同样以拒绝的形式返回，并包装为 RedisOpFailedError', async () => {
    const result = withRedisTimeout('getJob(2)', 1000, () => {
      throw new Error('同步失败')
    })

    await expect(result).rejects.toThrow(RedisOpFailedError)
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
