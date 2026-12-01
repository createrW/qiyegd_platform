import { Module } from '@nestjs/common'

import { DEFAULT_PROVISION_QUEUE_PREFIX, DEFAULT_WORKER_CONCURRENCY } from './resource-ticket.constants'
import { decryptCredential, parseMasterKeys } from './security/credential-vault'
import { validateProviderUrl } from './security/ssrf-guard'

/**
 * 资源工单运行参数（计划“关键参数与不变量”）。每次调用时读取环境变量，便于测试覆盖。
 * api 与 worker 启动时校验各自涉及的不变量，不满足即拒绝启动。
 */
export const RES_TICKET_CONFIG = Symbol('RES_TICKET_CONFIG')

/** 环境变量来源（默认 process.env），测试中可传入普通对象 */
export type EnvSource = Record<string, string | undefined>

export type ProviderDriver = 'mock' | 'http'

export interface HttpProviderConfig {
  baseUrl: string
  createPath: string
  token: string
  tokenEnc: string
  masterKeys: string
  allowHttp: boolean
  allowPrivateCidrs: string[]
}

export interface ResTicketConfig {
  /** 总轮次上限（首轮 + 手动重试轮次） */
  maxRounds: number
  /** 每轮自动尝试次数 */
  provisionAttempts: number
  /** 指数退避基数 */
  backoffMs: number
  /** 调用开通接口的超时 */
  providerTimeoutMs: number
  /** 执行租约时长 */
  leaseMs: number
  /** 入队与对账补投等待 Redis 的上限（计划 002 KTD3）：超时即放弃等待，底层命令不会被取消 */
  redisOpTimeoutMs: number
  /** bull Redis 前缀 */
  queuePrefix: string
  queueLockMs: number
  queueStalledIntervalMs: number
  queueMaxStalledCount: number
  reconcileIntervalMs: number
  reconcileMinAgeMs: number
  /** 单次对账最多处理的轮次数，防止积压时一次补投过多 */
  reconcileBatchSize: number
  /** 同一轮次对账连续失败达到该次数后暂停对它的对账（计划 003 KTD8） */
  reconcileFailureLimit: number
  /** 同一轮次最多补投的次数，达到后按 RECONCILE_REQUEUE_LIMIT 失败收尾（计划 003 KTD8） */
  requeueLimit: number
  /** 已开通资源剩余天数不超过该值时显示"即将到期"（计划 003 KTD6），经 /meta 下发给前端 */
  expiryWarningDays: number
  exportMaxRows: number
  heartbeatIntervalMs: number
  heartbeatTtlSeconds: number
  /** 心跳写 Redis 成功后刷新的文件，worker 容器的健康检查以它的更新时间判断进程是否活着（计划 003 KTD12） */
  heartbeatFile: string
  /** worker 从创建应用上下文（含首次心跳）到队列就绪的上限，超时以 1 退出（计划 003 KTD13） */
  workerStartupTimeoutMs: number
  /** 关闭时等待进行中的对账扫描结束的上限（计划 003 KTD13） */
  reconcileShutdownWaitMs: number
  /** 开通驱动类型：mock（模拟云）或 http（外部 HTTP Provider） */
  providerDriver: ProviderDriver
  /** 外部 HTTP Provider 配置 */
  httpProvider: HttpProviderConfig
  /** worker 并行处理的开通 job 数 */
  workerConcurrency: number
  /** 单用户同时允许处于待审批状态的工单上限 */
  maxPendingPerUser: number
  /** 单张工单因配置类错误（PROVIDER_CONFIG）最多返还的轮次额度上限 */
  maxConfigErrorCredits: number
  mockCloud: {
    enabled: boolean
    token: string
    baseUrl: string
    timeoutDelayMs: number
  }
}

function intEnv(env: EnvSource, key: string, fallback: number): number {
  const raw = env[key]
  if (raw === undefined || raw.trim() === '')
    return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value <= 0)
    throw new Error(`[resource-ticket] 环境变量 ${key} 必须是正整数，当前为 ${raw}`)
  return value
}

function boolEnv(env: EnvSource, key: string): boolean {
  const raw = (env[key] ?? '').trim().replace(/^["']|["']$/g, '').toLowerCase()
  return raw === 'true' || raw === '1'
}

function listEnv(env: EnvSource, key: string): string[] {
  const raw = (env[key] ?? '').trim()
  if (raw === '')
    return []
  return raw.split(',').map(item => item.trim()).filter(Boolean)
}

function pathEnv(env: EnvSource, key: string, fallback: string): string {
  const raw = (env[key] ?? '').trim()
  if (raw === '')
    return fallback
  return raw.startsWith('/') ? raw : `/${raw}`
}

function providerDriverEnv(env: EnvSource): ProviderDriver {
  const raw = (env.RES_PROVIDER_DRIVER ?? '').trim()
  if (raw === '')
    return 'mock'
  const normalized = raw.toLowerCase()
  if (normalized === 'mock' || normalized === 'http')
    return normalized
  throw new Error(`[resource-ticket] 环境变量 RES_PROVIDER_DRIVER 必须是 mock 或 http，当前为 ${raw}`)
}

export function loadResTicketConfig(env: EnvSource = process.env): ResTicketConfig {
  return {
    maxRounds: intEnv(env, 'RES_TICKET_MAX_ROUNDS', 3),
    provisionAttempts: intEnv(env, 'RES_PROVISION_ATTEMPTS', 3),
    backoffMs: intEnv(env, 'RES_PROVISION_BACKOFF_MS', 3000),
    providerTimeoutMs: intEnv(env, 'RES_PROVIDER_TIMEOUT_MS', 5000),
    leaseMs: intEnv(env, 'RES_PROVISION_LEASE_MS', 7000),
    redisOpTimeoutMs: intEnv(env, 'RES_REDIS_OP_TIMEOUT_MS', 3000),
    queuePrefix: (env.RES_QUEUE_PREFIX ?? '').trim() || DEFAULT_PROVISION_QUEUE_PREFIX,
    queueLockMs: intEnv(env, 'RES_QUEUE_LOCK_MS', 15000),
    queueStalledIntervalMs: intEnv(env, 'RES_QUEUE_STALLED_INTERVAL_MS', 5000),
    queueMaxStalledCount: 2,
    reconcileIntervalMs: intEnv(env, 'RES_RECONCILE_INTERVAL_MS', 15000),
    reconcileMinAgeMs: intEnv(env, 'RES_RECONCILE_MIN_AGE_MS', 20000),
    reconcileBatchSize: 50,
    reconcileFailureLimit: intEnv(env, 'RES_RECONCILE_FAILURE_LIMIT', 5),
    requeueLimit: intEnv(env, 'RES_REQUEUE_LIMIT', 5),
    expiryWarningDays: intEnv(env, 'RES_EXPIRY_WARNING_DAYS', 3),
    exportMaxRows: intEnv(env, 'RES_EXPORT_MAX_ROWS', 5000),
    heartbeatIntervalMs: 5000,
    heartbeatTtlSeconds: 15,
    heartbeatFile: (env.RES_WORKER_HEARTBEAT_FILE ?? '/tmp/res-worker-heartbeat').trim(),
    workerStartupTimeoutMs: intEnv(env, 'RES_WORKER_STARTUP_TIMEOUT_MS', 60_000),
    reconcileShutdownWaitMs: 10_000,
    providerDriver: providerDriverEnv(env),
    httpProvider: {
      baseUrl: (env.RES_PROVIDER_BASE_URL ?? '').trim().replace(/\/+$/, ''),
      createPath: pathEnv(env, 'RES_PROVIDER_CREATE_PATH', '/v1/instances'),
      token: (env.RES_PROVIDER_TOKEN ?? '').trim(),
      tokenEnc: (env.RES_PROVIDER_TOKEN_ENC ?? '').trim(),
      masterKeys: (env.RES_MASTER_KEYS ?? '').trim(),
      allowHttp: boolEnv(env, 'RES_PROVIDER_ALLOW_HTTP'),
      allowPrivateCidrs: listEnv(env, 'RES_PROVIDER_ALLOW_PRIVATE_CIDRS'),
    },
    workerConcurrency: intEnv(env, 'RES_WORKER_CONCURRENCY', DEFAULT_WORKER_CONCURRENCY),
    maxPendingPerUser: intEnv(env, 'RES_MAX_PENDING_PER_USER', 50),
    maxConfigErrorCredits: intEnv(env, 'RES_MAX_CONFIG_ERROR_CREDITS', 3),
    mockCloud: {
      enabled: boolEnv(env, 'MOCK_CLOUD_ENABLED'),
      token: (env.MOCK_CLOUD_TOKEN ?? '').trim(),
      baseUrl: (env.MOCK_CLOUD_BASE_URL ?? 'http://api:7001').trim().replace(/\/+$/, ''),
      timeoutDelayMs: intEnv(env, 'MOCK_CLOUD_TIMEOUT_DELAY_MS', 6500),
    },
  }
}

export const MIN_MOCK_TOKEN_LENGTH = 32

/** 时序不变量：调用超时 < 租约 < lockDuration/2；Redis 操作等待上限 < 租约；超时 < mock 延迟 < 超时 + 退避基数；对账最小年龄 > lockDuration */
export function timingViolations(cfg: ResTicketConfig): string[] {
  const violations: string[] = []
  if (!(cfg.providerTimeoutMs < cfg.leaseMs))
    violations.push(`调用超时 ${cfg.providerTimeoutMs}ms 必须小于租约 ${cfg.leaseMs}ms`)
  if (!(cfg.leaseMs < cfg.queueLockMs / 2))
    violations.push(`租约 ${cfg.leaseMs}ms 必须小于 lockDuration 的一半 ${cfg.queueLockMs / 2}ms`)
  // 持有租约的执行者写结果时可能被对账器的行锁短暂阻塞，阻塞时长受此上限约束，须短于租约
  if (!(cfg.redisOpTimeoutMs < cfg.leaseMs))
    violations.push(`Redis 操作等待上限 ${cfg.redisOpTimeoutMs}ms 必须小于租约 ${cfg.leaseMs}ms`)
  if (!(cfg.providerTimeoutMs < cfg.mockCloud.timeoutDelayMs && cfg.mockCloud.timeoutDelayMs < cfg.providerTimeoutMs + cfg.backoffMs))
    violations.push(`mock 超时延迟 ${cfg.mockCloud.timeoutDelayMs}ms 必须介于调用超时 ${cfg.providerTimeoutMs}ms 与“超时 + 退避基数” ${cfg.providerTimeoutMs + cfg.backoffMs}ms 之间`)
  if (!(cfg.reconcileMinAgeMs > cfg.queueLockMs))
    violations.push(`对账最小年龄 ${cfg.reconcileMinAgeMs}ms 必须大于 lockDuration ${cfg.queueLockMs}ms`)
  // 计划 003 KTD8 的两个上限与 KTD6 的到期提醒天数：0 或负数会让候选永远为空、补投立即失败或提醒失效，测试覆盖值也要经过这里
  for (const [name, value] of [
    ['对账失败上限 reconcileFailureLimit', cfg.reconcileFailureLimit],
    ['补投上限 requeueLimit', cfg.requeueLimit],
    ['到期提醒天数 expiryWarningDays', cfg.expiryWarningDays],
    ['worker 并发度 workerConcurrency', cfg.workerConcurrency],
    ['单用户待审上限 maxPendingPerUser', cfg.maxPendingPerUser],
    ['配置错误返还上限 maxConfigErrorCredits', cfg.maxConfigErrorCredits],
  ] as const) {
    if (!Number.isInteger(value) || value <= 0)
      violations.push(`${name} 必须是正整数，当前为 ${value}`)
  }
  return violations
}

export function assertTimingInvariants(cfg: ResTicketConfig): void {
  const violations = timingViolations(cfg)
  if (violations.length > 0)
    throw new Error(`[resource-ticket] 参数不满足时序不变量，拒绝启动：\n- ${violations.join('\n- ')}`)
}

/**
 * 解析外部 HTTP Provider 凭据：优先使用 RES_PROVIDER_TOKEN_ENC（AES-GCM 密文），
 * 否则回退至非空 RES_PROVIDER_TOKEN。失败或为空时 fail-fast 抛错且不泄露明文密钥。
 */
export function resolveHttpProviderToken(http: HttpProviderConfig): string {
  if (http.tokenEnc !== '') {
    const keys = parseMasterKeys(http.masterKeys)
    const token = decryptCredential(http.tokenEnc, keys).trim()
    if (token === '')
      throw new Error('[resource-ticket] RES_PROVIDER_TOKEN_ENC 解密结果为空，拒绝启动')
    return token
  }
  if (http.token !== '')
    return http.token
  throw new Error('[resource-ticket] RES_PROVIDER_DRIVER=http 时必须提供 RES_PROVIDER_TOKEN_ENC 或非空 RES_PROVIDER_TOKEN，拒绝启动')
}

/**
 * 当 providerDriver === 'http' 时，启动阶段即校验 URL 安全性（含 SSRF 策略）与凭据可解析性。
 */
export function assertHttpProviderConfig(cfg: ResTicketConfig): { parsedBaseUrl: URL, token: string } | null {
  if (cfg.providerDriver !== 'http')
    return null
  const parsedBaseUrl = validateProviderUrl(cfg.httpProvider.baseUrl, {
    allowHttp: cfg.httpProvider.allowHttp,
    allowPrivateCidrs: cfg.httpProvider.allowPrivateCidrs,
  })
  const token = resolveHttpProviderToken(cfg.httpProvider)
  return { parsedBaseUrl, token }
}

/**
 * mock 云接口开启时令牌必须存在且足够长（KTD10），且不允许在生产环境开启（计划 002 KTD1）。
 * 本 MVP 不支持生产运行：生产禁开只让误配的进程拒绝启动，不代表存在可用的生产开通配置（worker 只有调用模拟云的实现）。
 * 只认去空白、不分大小写后等于 production 的 NODE_ENV；未设置或 prod、staging 等别名不在保护范围内，属有意取舍。
 * 不提供覆盖开关，否则会重新制造同一缺口。env 参数仅供测试注入。
 */
export function assertMockCloudConfig(cfg: ResTicketConfig, env: EnvSource = process.env): void {
  if (!cfg.mockCloud.enabled)
    return
  if ((env.NODE_ENV ?? '').trim().toLowerCase() === 'production') {
    throw new Error(
      '[resource-ticket] NODE_ENV=production 时不允许开启模拟云（MOCK_CLOUD_ENABLED=true），拒绝启动：本 MVP 不支持生产运行，请关闭 MOCK_CLOUD_ENABLED 或改在非生产环境运行',
    )
  }
  if (cfg.mockCloud.token.length < MIN_MOCK_TOKEN_LENGTH) {
    throw new Error(
      `[resource-ticket] MOCK_CLOUD_ENABLED=true 但 MOCK_CLOUD_TOKEN 缺失或短于 ${MIN_MOCK_TOKEN_LENGTH} 位，拒绝启动`,
    )
  }
}

/** 以 RES_TICKET_CONFIG 注入运行参数；api 与 worker 共用 */
@Module({
  providers: [{ provide: RES_TICKET_CONFIG, useFactory: () => loadResTicketConfig() }],
  exports: [RES_TICKET_CONFIG],
})
export class ResTicketConfigModule {}
