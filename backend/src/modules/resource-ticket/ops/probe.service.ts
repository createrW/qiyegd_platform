import { Injectable } from '@nestjs/common'
import { InjectEntityManager } from '@nestjs/typeorm'
import Redis from 'ioredis'
import { EntityManager } from 'typeorm'

import { InjectRedis } from '~/common/decorators/inject-redis.decorator'

import { errorClassOf, ResLog } from '../observability/res-log'

/** 每个依赖检查的等待上限：超过即判为不可用，保证就绪接口在 3 秒内答复（计划 003 KTD12） */
export const PROBE_CHECK_TIMEOUT_MS = 2000

export type DependencyState = 'up' | 'down'

export interface ReadinessReport {
  status: 'ok' | 'unavailable'
  checks: { mysql: DependencyState, redis: DependencyState }
}

type Dependency = keyof ReadinessReport['checks']

class ProbeTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`依赖检查超过 ${timeoutMs}ms`)
    this.name = 'ProbeTimeoutError'
  }
}

/** 超时即拒绝；被放弃的调用稍后失败时吞掉其错误，避免出现未处理的拒绝 */
function withTimeout<T>(run: () => Promise<T>, timeoutMs: number): Promise<T> {
  const pending = (async () => run())()
  pending.catch(() => {})
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProbeTimeoutError(timeoutMs)), timeoutMs)
  })
  return Promise.race([pending, timeout]).finally(() => clearTimeout(timer))
}

/**
 * 就绪检查（计划 003 KTD12）：并行检查 MySQL（SELECT 1）与 Redis（PING），各有 2 秒上限。
 * 同一时刻至多一次在途检查，并发请求共用其结果；检查结束即释放、不缓存，故障开始后不会继续返回旧的 200。
 * 结果只含各依赖的 up/down；失败原因只以错误类别写进日志，且只在状态变化时记录，故障期间不会每次探测都刷日志。
 */
@Injectable()
export class ProbeService {
  private readonly log = new ResLog(ProbeService.name)
  private inFlight: Promise<ReadinessReport> | null = null
  private readonly lastStates: Partial<Record<Dependency, DependencyState>> = {}

  constructor(
    @InjectEntityManager() private readonly em: EntityManager,
    @InjectRedis() private readonly redis: Redis,
  ) {}

  readiness(): Promise<ReadinessReport> {
    if (!this.inFlight) {
      this.inFlight = this.checkAll().finally(() => {
        this.inFlight = null
      })
    }
    return this.inFlight
  }

  private async checkAll(): Promise<ReadinessReport> {
    const [mysql, redis] = await Promise.all([
      this.check('mysql', () => this.em.query('SELECT 1')),
      this.check('redis', () => this.redis.ping()),
    ])
    return { status: mysql === 'up' && redis === 'up' ? 'ok' : 'unavailable', checks: { mysql, redis } }
  }

  private async check(dependency: Dependency, run: () => Promise<unknown>): Promise<DependencyState> {
    try {
      await withTimeout(run, PROBE_CHECK_TIMEOUT_MS)
      this.recordTransition(dependency, 'up')
      return 'up'
    }
    catch (error) {
      this.recordTransition(dependency, 'down', error)
      return 'down'
    }
  }

  private recordTransition(dependency: Dependency, state: DependencyState, failure?: unknown): void {
    const previous = this.lastStates[dependency]
    this.lastStates[dependency] = state
    if (previous === state)
      return
    if (state === 'down')
      this.log.warn('probe.dependency_down', { op: dependency, errorClass: errorClassOf(failure) })
    else if (previous === 'down')
      this.log.info('probe.dependency_up', { op: dependency })
  }
}
