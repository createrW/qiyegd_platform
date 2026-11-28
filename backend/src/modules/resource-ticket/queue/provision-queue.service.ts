import { InjectQueue } from '@nestjs/bull'
import { Inject, Injectable } from '@nestjs/common'
import { JobStatus, Queue } from 'bull'

import { ResLog } from '../observability/res-log'
import { QueueDepth } from '../ops/worker-snapshot'
import { RES_TICKET_CONFIG, ResTicketConfig } from '../resource-ticket.config'
import { PROVISION_JOB, PROVISION_JOB_KEEP, PROVISION_QUEUE, ProvisionJobData, provisionJobId } from '../resource-ticket.constants'
import { withRedisTimeout } from './redis-timeout'

export type ProvisionJobState = JobStatus | 'stuck' | 'missing'

/** bull 中仍会被处理的状态：对账器视为健康，不补投 */
const LIVE_STATES = new Set<ProvisionJobState>(['waiting', 'active', 'delayed', 'paused'])

export function isLiveJobState(state: ProvisionJobState): boolean {
  return LIVE_STATES.has(state)
}

/** 已结束且仍被保留（removeOnComplete/removeOnFail）的状态 */
const FINISHED_STATES = new Set<ProvisionJobState>(['completed', 'failed'])

/**
 * 事务提交后的投递与对账补投（KTD9）。
 * 去重依赖固定 jobId：job 仍存在时重复 add 返回原 job（bull addJob-6.lua）；
 * job 已被清理时去重失效，因此业务层的权威仍是数据库状态。
 */
@Injectable()
export class ProvisionQueueService {
  private readonly log = new ResLog(ProvisionQueueService.name)

  constructor(
    @InjectQueue(PROVISION_QUEUE) private readonly queue: Queue<ProvisionJobData>,
    @Inject(RES_TICKET_CONFIG) private readonly config: ResTicketConfig,
  ) {}

  /**
   * 为新建的执行轮次投递 job。每个轮次只投递一次，同 jobId 的 job 若已结束，说明执行轮次 id 被复用
   * （数据库重建或恢复到较早时间点，而 Redis 仍保留历史 job）：不移除的话 bull 会直接返回旧 job、
   * 不再投递，新轮次只能等对账器补投。仍在等待/执行/延迟中的 job 保持原样，靠固定 jobId 去重。
   * 整个操作受 Redis 等待上限约束（计划 002 KTD3），超时抛 RedisOpTimeoutError，由调用方按入队失败处理。
   */
  async enqueue(executionId: number, attempts: number = this.config.provisionAttempts): Promise<string> {
    return withRedisTimeout(`enqueue(${executionId})`, this.config.redisOpTimeoutMs, async () => {
      const stale = await this.queue.getJob(provisionJobId(executionId))
      if (stale) {
        const state = (await stale.getState()) as ProvisionJobState
        if (FINISHED_STATES.has(state)) {
          // jobId 被已结束的旧 job 占用，疑似执行轮次 id 复用：移除后重新投递
          this.log.warn('queue.stale_job_replaced', { executionId, jobId: provisionJobId(executionId), state })
          await stale.remove()
        }
      }
      return this.add(executionId, attempts)
    })
  }

  /** 队列各状态的 job 数，写入 worker 快照（计划 003 KTD11）；受 Redis 等待上限约束，失败以 RedisOpError 抛出 */
  async jobCounts(): Promise<QueueDepth> {
    return withRedisTimeout('jobCounts', this.config.redisOpTimeoutMs, async () => {
      const counts = await this.queue.getJobCounts()
      return { waiting: counts.waiting, active: counts.active, delayed: counts.delayed, failed: counts.failed }
    })
  }

  /** 只读查询 job 状态；与其他 Redis 操作一样受等待上限约束，失败以 RedisOpError 抛出（计划 003 KTD8） */
  async jobState(executionId: number): Promise<ProvisionJobState> {
    return withRedisTimeout(`jobState(${executionId})`, this.config.redisOpTimeoutMs, async () => {
      const job = await this.queue.getJob(provisionJobId(executionId))
      if (!job)
        return 'missing'
      return (await job.getState()) as ProvisionJobState
    })
  }

  /**
   * 对账补投：job 仍在等待/执行/延迟中视为健康；缺失、已完成、已失败或卡住时先删除旧 job，
   * 再以剩余自动尝试次数重新加入。返回实际动作，供调用方写事件。
   * 对账器在持有轮次行锁的事务内调用，因此整个操作受 Redis 等待上限约束（计划 002 KTD3），超时抛 RedisOpTimeoutError。
   */
  async ensureRequeued(executionId: number, attempts: number): Promise<{ action: 'healthy' | 'requeued', previousState: ProvisionJobState }> {
    return withRedisTimeout(`ensureRequeued(${executionId})`, this.config.redisOpTimeoutMs, async () => {
      const job = await this.queue.getJob(provisionJobId(executionId))
      const previousState: ProvisionJobState = job ? ((await job.getState()) as ProvisionJobState) : 'missing'
      if (LIVE_STATES.has(previousState))
        return { action: 'healthy' as const, previousState }
      if (job)
        await job.remove()
      await this.add(executionId, attempts)
      return { action: 'requeued' as const, previousState }
    })
  }

  private async add(executionId: number, attempts: number): Promise<string> {
    const job = await this.queue.add(PROVISION_JOB, { executionId }, {
      jobId: provisionJobId(executionId),
      attempts,
      backoff: { type: 'exponential', delay: this.config.backoffMs },
      ...PROVISION_JOB_KEEP,
    })
    return String(job.id)
  }
}
