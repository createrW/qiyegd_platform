import { InjectQueue } from '@nestjs/bull'
import { Inject, Injectable } from '@nestjs/common'
import { JobStatus, Queue } from 'bull'

import { RES_TICKET_CONFIG, ResTicketConfig } from '../resource-ticket.config'
import { PROVISION_JOB, PROVISION_JOB_KEEP, PROVISION_QUEUE, ProvisionJobData, provisionJobId } from '../resource-ticket.constants'

export type ProvisionJobState = JobStatus | 'stuck' | 'missing'

/** bull 中仍会被处理的状态：对账器视为健康，不补投 */
const LIVE_STATES = new Set<ProvisionJobState>(['waiting', 'active', 'delayed', 'paused'])

/**
 * 事务提交后的投递与对账补投（KTD9）。
 * 去重依赖固定 jobId：job 仍存在时重复 add 返回原 job（bull addJob-6.lua）；
 * job 已被清理时去重失效，因此业务层的权威仍是数据库状态。
 */
@Injectable()
export class ProvisionQueueService {
  constructor(
    @InjectQueue(PROVISION_QUEUE) private readonly queue: Queue<ProvisionJobData>,
    @Inject(RES_TICKET_CONFIG) private readonly config: ResTicketConfig,
  ) {}

  async enqueue(executionId: number, attempts: number = this.config.provisionAttempts): Promise<string> {
    const job = await this.queue.add(PROVISION_JOB, { executionId }, {
      jobId: provisionJobId(executionId),
      attempts,
      backoff: { type: 'exponential', delay: this.config.backoffMs },
      ...PROVISION_JOB_KEEP,
    })
    return String(job.id)
  }

  async jobState(executionId: number): Promise<ProvisionJobState> {
    const job = await this.queue.getJob(provisionJobId(executionId))
    if (!job)
      return 'missing'
    return (await job.getState()) as ProvisionJobState
  }

  /**
   * 对账补投：job 仍在等待/执行/延迟中视为健康；缺失、已完成、已失败或卡住时先删除旧 job，
   * 再以剩余自动尝试次数重新加入。返回实际动作，供调用方写事件。
   */
  async ensureRequeued(executionId: number, attempts: number): Promise<{ action: 'healthy' | 'requeued', previousState: ProvisionJobState }> {
    const job = await this.queue.getJob(provisionJobId(executionId))
    const previousState: ProvisionJobState = job ? ((await job.getState()) as ProvisionJobState) : 'missing'
    if (LIVE_STATES.has(previousState))
      return { action: 'healthy', previousState }
    if (job)
      await job.remove()
    await this.enqueue(executionId, attempts)
    return { action: 'requeued', previousState }
  }

  get rawQueue(): Queue<ProvisionJobData> {
    return this.queue
  }
}
