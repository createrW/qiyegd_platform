import { Logger } from '@nestjs/common'

import { PROBE_CHECK_TIMEOUT_MS, ProbeService } from './probe.service'

function deferred<T>() {
  let resolve: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

/** 以替身依赖构造探针服务：query 对应 MySQL 的 SELECT 1，ping 对应 Redis 的 PING */
function serviceWith(query: () => Promise<unknown>, ping: () => Promise<unknown>) {
  const em = { query: jest.fn(query) }
  const redis = { ping: jest.fn(ping) }
  return { service: new ProbeService(em as never, redis as never), em, redis }
}

describe('就绪检查服务（计划 003 KTD12）', () => {
  let lines: string[]

  beforeEach(() => {
    lines = []
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((message: unknown) => {
        lines.push(String(message))
      })
    }
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  it('同时发起的 10 个检查只触发一次 MySQL 与一次 Redis 检查且结果一致；上一次完成后的新请求会重新检查', async () => {
    const db = deferred<unknown>()
    const cache = deferred<unknown>()
    const { service, em, redis } = serviceWith(() => db.promise, () => cache.promise)

    const pending = Array.from({ length: 10 }, () => service.readiness())
    expect(em.query).toHaveBeenCalledTimes(1)
    expect(redis.ping).toHaveBeenCalledTimes(1)
    db.resolve([{ 1: 1 }])
    cache.resolve('PONG')
    const reports = await Promise.all(pending)
    expect(new Set(reports).size).toBe(1)
    expect(reports[0]).toEqual({ status: 'ok', checks: { mysql: 'up', redis: 'up' } })

    // 不缓存结果：故障开始后的下一次请求立即反映出来
    redis.ping.mockImplementation(async () => {
      throw new Error('connect ECONNREFUSED 10.0.0.1:6379')
    })
    expect(await service.readiness()).toEqual({ status: 'unavailable', checks: { mysql: 'up', redis: 'down' } })
    expect(em.query).toHaveBeenCalledTimes(2)
    expect(redis.ping).toHaveBeenCalledTimes(2)
  })

  it('依赖不答复时在 2 秒上限后判为 down，另一个依赖的结果不受影响', async () => {
    jest.useFakeTimers()
    const { service } = serviceWith(() => new Promise(() => {}), async () => 'PONG')
    const pending = service.readiness()
    await jest.advanceTimersByTimeAsync(PROBE_CHECK_TIMEOUT_MS - 1)
    let settled = false
    void pending.then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    await jest.advanceTimersByTimeAsync(1)
    expect(await pending).toEqual({ status: 'unavailable', checks: { mysql: 'down', redis: 'up' } })
  })

  it('只在状态变化时记日志：连续不可用只记一次 dependency_down，恢复时记一次 dependency_up；日志与结果都不含错误原文', async () => {
    let failing = true
    const { service } = serviceWith(async () => [{ 1: 1 }], async () => {
      if (failing)
        throw Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:6379'), { code: 'ECONNREFUSED' })
      return 'PONG'
    })

    const reports = [await service.readiness(), await service.readiness(), await service.readiness()]
    failing = false
    await service.readiness()
    await service.readiness()

    expect(lines.filter(line => line.startsWith('event=probe.'))).toEqual([
      'event=probe.dependency_down errorClass=Error:ECONNREFUSED op=redis src=ProbeService',
      'event=probe.dependency_up op=redis src=ProbeService',
    ])
    const everything = `${lines.join('\n')}\n${JSON.stringify(reports)}`
    expect(everything).not.toContain('10.0.0.1')
    expect(everything).not.toContain('connect ECONNREFUSED')
  })
})
