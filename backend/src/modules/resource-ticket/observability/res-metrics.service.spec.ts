import { ResMetricsService } from './res-metrics.service'

describe('指标服务 ResMetricsService 低基数指标与环形延迟窗', () => {
  it('空窗口初始状态返回零计数与 null 分位，并带进程资源字段', () => {
    const metrics = new ResMetricsService()
    const snap = metrics.snapshot()

    expect(snap.requestsTotal).toBe(0)
    expect(snap.provisionAttemptsTotal).toEqual([])
    expect(snap.ssrfBlockedTotal).toBe(0)
    expect(snap.quotaRejectedTotal).toBe(0)
    expect(snap.reconcileScansTotal).toBe(0)
    expect(snap.provisionLatencyMs).toEqual({
      sampleCount: 0,
      windowSize: 0,
      p50Ms: null,
      p95Ms: null,
      p99Ms: null,
    })
    expect(snap.process.rssBytes).toBeGreaterThan(0)
    expect(snap.process.heapUsedBytes).toBeGreaterThan(0)
    expect(snap.process.uptimeSeconds).toBeGreaterThanOrEqual(0)
  })

  it('严格收敛错误码维度并聚合低基数计数', () => {
    const metrics = new ResMetricsService()
    metrics.recordRequest()
    metrics.recordRequest()
    metrics.recordSsrfBlocked()
    metrics.recordQuotaRejected()
    metrics.recordReconcileScan()

    metrics.recordProvisionAttempt('SUCCEEDED', null, 120)
    metrics.recordProvisionAttempt('SUCCEEDED', undefined, 80)
    metrics.recordProvisionAttempt('FAILED', 'PROVIDER_TIMEOUT', 5000)
    metrics.recordProvisionAttempt('FAILED', 'DYNAMIC_USER_STRING_SHOULD_NOT_LEAK', 300)
    metrics.recordProvisionAttempt('SKIPPED')

    const snap = metrics.snapshot()
    expect(snap.requestsTotal).toBe(2)
    expect(snap.ssrfBlockedTotal).toBe(1)
    expect(snap.quotaRejectedTotal).toBe(1)
    expect(snap.reconcileScansTotal).toBe(1)
    expect(snap.provisionAttemptsTotal).toEqual([
      { outcome: 'FAILED', errorCode: 'OTHER', count: 1 },
      { outcome: 'FAILED', errorCode: 'PROVIDER_TIMEOUT', count: 1 },
      { outcome: 'SKIPPED', errorCode: 'NONE', count: 1 },
      { outcome: 'SUCCEEDED', errorCode: 'NONE', count: 2 },
    ])
    expect(JSON.stringify(snap)).not.toContain('DYNAMIC_USER_STRING_SHOULD_NOT_LEAK')
  })

  it('环形窗口覆写旧样本后保持固定容量并正确计算 p50/p95/p99', () => {
    const metrics = ResMetricsService.withWindowSize(100)
    // 先写入 50 个极高耗时，再写入 100 个 1..100 覆盖全部旧样本
    for (let i = 0; i < 50; i += 1)
      metrics.recordProvisionDuration(9999)
    for (let i = 1; i <= 100; i += 1)
      metrics.recordProvisionDuration(i)

    const latency = metrics.latencySummary()
    expect(latency).toEqual({
      sampleCount: 150,
      windowSize: 100,
      p50Ms: 50,
      p95Ms: 95,
      p99Ms: 99,
    })
  })

  it('忽略 NaN 与 Infinity 并把负数归零', () => {
    const metrics = new ResMetricsService()
    metrics.recordProvisionDuration(Number.NaN)
    metrics.recordProvisionDuration(Number.POSITIVE_INFINITY)
    metrics.recordProvisionDuration(-15)
    metrics.recordProvisionDuration(42.6)

    expect(metrics.latencySummary()).toEqual({
      sampleCount: 2,
      windowSize: 2,
      p50Ms: 0,
      p95Ms: 43,
      p99Ms: 43,
    })
  })
})
