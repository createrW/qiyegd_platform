import { assertMockCloudConfig, loadResTicketConfig, timingViolations } from './resource-ticket.config'

describe('资源工单运行参数', () => {
  describe('等待上限 RES_REDIS_OP_TIMEOUT_MS（计划 002 KTD3）', () => {
    it('缺省为 3000ms，且默认参数满足全部时序不变量', () => {
      const cfg = loadResTicketConfig({})

      expect(cfg.redisOpTimeoutMs).toBe(3000)
      expect(timingViolations(cfg)).toEqual([])
    })

    it('可由环境变量覆盖', () => {
      expect(loadResTicketConfig({ RES_REDIS_OP_TIMEOUT_MS: '1500' }).redisOpTimeoutMs).toBe(1500)
    })

    it.each(['0', '-1', '2.5', 'abc'])('非正整数 %s 在读取配置时即抛错', (raw) => {
      expect(() => loadResTicketConfig({ RES_REDIS_OP_TIMEOUT_MS: raw })).toThrow('RES_REDIS_OP_TIMEOUT_MS 必须是正整数')
    })

    it('不小于执行租约时报告时序违例', () => {
      const equal = loadResTicketConfig({ RES_REDIS_OP_TIMEOUT_MS: '7000', RES_PROVISION_LEASE_MS: '7000' })
      const larger = loadResTicketConfig({ RES_REDIS_OP_TIMEOUT_MS: '8000' })

      expect(timingViolations(equal)).toEqual([expect.stringContaining('Redis 操作等待上限 7000ms 必须小于租约 7000ms')])
      expect(timingViolations(larger)).toEqual([expect.stringContaining('Redis 操作等待上限 8000ms 必须小于租约 7000ms')])
    })
  })

  describe('对账失败上限与补投上限（计划 003 KTD8）', () => {
    it('缺省都是 5，可由环境变量覆盖', () => {
      expect(loadResTicketConfig({})).toMatchObject({ reconcileFailureLimit: 5, requeueLimit: 5 })
      expect(loadResTicketConfig({ RES_RECONCILE_FAILURE_LIMIT: '3', RES_REQUEUE_LIMIT: '8' })).toMatchObject({ reconcileFailureLimit: 3, requeueLimit: 8 })
    })

    it('环境变量不是正整数时在读取配置时即抛错', () => {
      expect(() => loadResTicketConfig({ RES_REQUEUE_LIMIT: '0' })).toThrow('RES_REQUEUE_LIMIT 必须是正整数')
    })

    it('配置对象里的值不是正整数时报告违例', () => {
      const cfg = { ...loadResTicketConfig({}), reconcileFailureLimit: 0, requeueLimit: 2.5 }
      expect(timingViolations(cfg)).toEqual([
        expect.stringContaining('对账失败上限 reconcileFailureLimit 必须是正整数，当前为 0'),
        expect.stringContaining('补投上限 requeueLimit 必须是正整数，当前为 2.5'),
      ])
    })
  })

  describe('到期提醒天数（计划 003 KTD6）', () => {
    it('缺省 3 天，可由 RES_EXPIRY_WARNING_DAYS 覆盖', () => {
      expect(loadResTicketConfig({}).expiryWarningDays).toBe(3)
      expect(loadResTicketConfig({ RES_EXPIRY_WARNING_DAYS: '7' }).expiryWarningDays).toBe(7)
    })

    it('不是正整数时读取配置即抛错；配置对象里为 0 时报告违例', () => {
      expect(() => loadResTicketConfig({ RES_EXPIRY_WARNING_DAYS: '-1' })).toThrow('RES_EXPIRY_WARNING_DAYS 必须是正整数')
      expect(timingViolations({ ...loadResTicketConfig({}), expiryWarningDays: 0 }))
        .toEqual([expect.stringContaining('到期提醒天数 expiryWarningDays 必须是正整数，当前为 0')])
    })
  })
})

describe('模拟云生产环境禁开（计划 002 KTD1）', () => {
  const TOKEN = 'mock-cloud-token-for-config-spec-0123456789'
  const enabledConfig = () => loadResTicketConfig({ MOCK_CLOUD_ENABLED: 'true', MOCK_CLOUD_TOKEN: TOKEN })

  it('covers AE1：NODE_ENV=production 且开关打开、令牌合法时拒绝启动，信息含 NODE_ENV 与 MOCK_CLOUD_ENABLED', () => {
    expect(() => assertMockCloudConfig(enabledConfig(), { NODE_ENV: 'production' })).toThrow(/NODE_ENV=production.*MOCK_CLOUD_ENABLED/)
  })

  it.each(['Production', ' production ', 'PRODUCTION'])('大小写与空白变体 %p 同样拒绝', (value) => {
    expect(() => assertMockCloudConfig(enabledConfig(), { NODE_ENV: value })).toThrow('NODE_ENV=production')
  })

  it('production 但开关关闭时不拒绝', () => {
    expect(() => assertMockCloudConfig(loadResTicketConfig({}), { NODE_ENV: 'production' })).not.toThrow()
  })

  it.each(['development', 'test', undefined])('非生产取值（NODE_ENV=%p）下开关打开且令牌合法，不拒绝', (value) => {
    expect(() => assertMockCloudConfig(enabledConfig(), { NODE_ENV: value })).not.toThrow()
  })

  it.each(['prod', 'staging'])('别名 %p 不在保护范围内，不拒绝（有意取舍：只认精确的 production）', (value) => {
    expect(() => assertMockCloudConfig(enabledConfig(), { NODE_ENV: value })).not.toThrow()
  })

  it('开关打开但令牌过短时沿用既有错误', () => {
    const shortToken = loadResTicketConfig({ MOCK_CLOUD_ENABLED: 'true', MOCK_CLOUD_TOKEN: 'too-short' })

    expect(() => assertMockCloudConfig(shortToken, { NODE_ENV: 'development' })).toThrow('MOCK_CLOUD_TOKEN 缺失或短于 32 位')
  })
})
