import { BullQueueEvents, OnQueueEvent, OnQueueFailed, OnQueueStalled, Process, Processor } from '@nestjs/bull'
import { Job } from 'bull'

import { errorClassOf, ResLog } from '../observability/res-log'
import { PROVISION_CONCURRENCY, PROVISION_JOB, PROVISION_QUEUE, ProvisionJobData } from '../resource-ticket.constants'
import { ExecuteOutcome, ProvisionAttemptError, ProvisionExecutorService } from './provision-executor.service'

/**
 * 开通 job 处理器：只把 job 交给执行服务。与上游 task.processor 不同，失败必须向外抛出，
 * bull 才会按 attempts 与指数退避重试；终态回写在执行服务内完成，不依赖 failed 事件。
 * 队列事件只用于留下可检索的日志（计划 003 R4），只记录类别与编号，不记录错误原文。
 */
@Processor(PROVISION_QUEUE)
export class ProvisionProcessor {
  private readonly log = new ResLog(ProvisionProcessor.name)

  constructor(private readonly executor: ProvisionExecutorService) {}

  @Process({ name: PROVISION_JOB, concurrency: PROVISION_CONCURRENCY })
  async handle(job: Job<ProvisionJobData>): Promise<ExecuteOutcome> {
    return this.executor.execute({
      executionId: Number(job.data.executionId),
      attemptsMade: job.attemptsMade,
      attempts: job.opts.attempts ?? 1,
    })
  }

  /**
   * 队列客户端出错（多为 Redis 连接问题）。用通用的 OnQueueEvent 注册：lint 规则 unicorn/throw-new-error
   * 会把名为 OnQueueError 的装饰器调用误判为"未用 new 创建错误"。
   */
  @OnQueueEvent(BullQueueEvents.ERROR)
  onError(error: Error): void {
    this.log.error('queue.error', { errorClass: errorClassOf(error) })
  }

  /**
   * 本 worker 处理的 job 失败。已落库的开通失败（ProvisionAttemptError）记录错误码与执行服务判定的"本轮是否最终"；
   * 其他意外错误记录错误类别，是否最终按 bull 剩余的尝试次数判断。
   */
  @OnQueueFailed()
  onFailed(job: Job<ProvisionJobData>, error: Error): void {
    const recorded = error instanceof ProvisionAttemptError
    this.log.warn('job.failed', {
      executionId: Number(job.data?.executionId),
      jobId: String(job.id),
      attemptsMade: job.attemptsMade,
      errorCode: recorded ? error.code : undefined,
      errorClass: recorded ? undefined : errorClassOf(error),
      final: recorded ? error.final : job.attemptsMade >= (job.opts?.attempts ?? 1),
    })
  }

  /** job 的锁过期而被判为卡死：bull 会把它放回等待，或在超过卡死次数后判为失败 */
  @OnQueueStalled()
  onStalled(job: Job<ProvisionJobData>): void {
    this.log.warn('job.stalled', { executionId: Number(job.data?.executionId), jobId: String(job.id) })
  }
}
