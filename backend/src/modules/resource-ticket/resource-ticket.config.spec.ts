import { randomBytes } from 'node:crypto'

import {
  assertHttpProviderConfig,
  assertMockCloudConfig,
  loadResTicketConfig,
  timingViolations,
} from './resource-ticket.config'
import { encryptCredential } from './security/credential-vault'
import { SsrfBlockedError } from './security/ssrf-guard'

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

describe('外部 Provider、并发与配额配置（Phase 2）', () => {
  it('默认值正确且满足时序不变量', () => {
    const cfg = loadResTicketConfig({})
    expect(cfg.providerDriver).toBe('mock')
    expect(cfg.workerConcurrency).toBe(4)
    expect(cfg.maxPendingPerUser).toBe(50)
    expect(cfg.maxConfigErrorCredits).toBe(3)
    expect(cfg.httpProvider).toEqual({
      baseUrl: '',
      createPath: '/v1/instances',
      token: '',
      tokenEnc: '',
      masterKeys: '',
      allowHttp: false,
      allowPrivateCidrs: [],
    })
    expect(timingViolations(cfg)).toEqual([])
  })

  it('环境变量 RES_PROVIDER_DRIVER 只接受 mock 或 http，非法值 fail-fast 抛错', () => {
    expect(loadResTicketConfig({ RES_PROVIDER_DRIVER: 'http' }).providerDriver).toBe('http')
    expect(loadResTicketConfig({ RES_PROVIDER_DRIVER: 'MOCK' }).providerDriver).toBe('mock')
    expect(() => loadResTicketConfig({ RES_PROVIDER_DRIVER: 'grpc' })).toThrow('RES_PROVIDER_DRIVER 必须是 mock 或 http')
  })

  it.each([
    'RES_WORKER_CONCURRENCY',
    'RES_MAX_PENDING_PER_USER',
    'RES_MAX_CONFIG_ERROR_CREDITS',
  ])('%s 非正整数时读取配置即 fail-fast 抛错', (key) => {
    expect(() => loadResTicketConfig({ [key]: '0' })).toThrow(`${key} 必须是正整数`)
    expect(() => loadResTicketConfig({ [key]: '-3' })).toThrow(`${key} 必须是正整数`)
    expect(() => loadResTicketConfig({ [key]: '1.5' })).toThrow(`${key} 必须是正整数`)
    expect(() => loadResTicketConfig({ [key]: 'abc' })).toThrow(`${key} 必须是正整数`)
  })

  it('正确解析 httpProvider 路径、CIDR 白名单与布尔开关', () => {
    const cfg = loadResTicketConfig({
      RES_PROVIDER_DRIVER: 'http',
      RES_PROVIDER_BASE_URL: 'https://cloud.example.com/api///',
      RES_PROVIDER_CREATE_PATH: 'v2/vms',
      RES_PROVIDER_ALLOW_HTTP: 'true',
      RES_PROVIDER_ALLOW_PRIVATE_CIDRS: '127.0.0.0/8, 10.0.0.0/8',
    })
    expect(cfg.httpProvider.baseUrl).toBe('https://cloud.example.com/api')
    expect(cfg.httpProvider.createPath).toBe('/v2/vms')
    expect(cfg.httpProvider.allowHttp).toBe(true)
    expect(cfg.httpProvider.allowPrivateCidrs).toEqual(['127.0.0.0/8', '10.0.0.0/8'])
  })

  it('providerDriver=mock 时 assertHttpProviderConfig 不校验外部 URL 与凭据', () => {
    expect(assertHttpProviderConfig(loadResTicketConfig({}))).toBeNull()
  })

  it('providerDriver=http 时校验 URL 安全性与凭据（支持明文与 AES-GCM 密文）', () => {
    expect(() => assertHttpProviderConfig(loadResTicketConfig({
      RES_PROVIDER_DRIVER: 'http',
      RES_PROVIDER_BASE_URL: 'http://169.254.169.254',
      RES_PROVIDER_ALLOW_HTTP: 'true',
      RES_PROVIDER_TOKEN: 'secret-token',
    }))).toThrow(SsrfBlockedError)

    expect(() => assertHttpProviderConfig(loadResTicketConfig({
      RES_PROVIDER_DRIVER: 'http',
      RES_PROVIDER_BASE_URL: 'https://cloud.example.com',
    }))).toThrow('必须提供 RES_PROVIDER_TOKEN_ENC 或非空 RES_PROVIDER_TOKEN')

    const keyB64 = randomBytes(32).toString('base64')
    const keys = new Map([['k1', Buffer.from(keyB64, 'base64')]])
    const enc = encryptCredential('bearer-token-xyz', 'k1', keys)

    const resolved = assertHttpProviderConfig(loadResTicketConfig({
      RES_PROVIDER_DRIVER: 'http',
      RES_PROVIDER_BASE_URL: 'https://cloud.example.com',
      RES_PROVIDER_TOKEN_ENC: enc,
      RES_MASTER_KEYS: `k1:${keyB64}`,
    }))
    expect(resolved?.token).toBe('bearer-token-xyz')
    expect(resolved?.parsedBaseUrl.hostname).toBe('cloud.example.com')

    expect(() => assertHttpProviderConfig(loadResTicketConfig({
      RES_PROVIDER_DRIVER: 'http',
      RES_PROVIDER_BASE_URL: 'https://cloud.example.com',
      RES_PROVIDER_TOKEN_ENC: enc,
      RES_MASTER_KEYS: `k2:${randomBytes(32).toString('base64')}`,
    }))).toThrow('kid=k1 不存在或已撤销')
  })
})
