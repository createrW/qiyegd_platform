import { Process, Processor } from '@nestjs/bull'
import { Job } from 'bull'

import { PROVISION_CONCURRENCY, PROVISION_JOB, PROVISION_QUEUE, ProvisionJobData } from '../resource-ticket.constants'
import { ExecuteOutcome, ProvisionExecutorService } from './provision-executor.service'

/**
 * 开通 job 处理器：只把 job 交给执行服务。与上游 task.processor 不同，失败必须向外抛出，
 * bull 才会按 attempts 与指数退避重试；终态回写在执行服务内完成，不依赖 failed 事件。
 */
@Processor(PROVISION_QUEUE)
export class ProvisionProcessor {
  constructor(private readonly executor: ProvisionExecutorService) {}

  @Process({ name: PROVISION_JOB, concurrency: PROVISION_CONCURRENCY })
  async handle(job: Job<ProvisionJobData>): Promise<ExecuteOutcome> {
    return this.executor.execute({
      executionId: Number(job.data.executionId),
      attemptsMade: job.attemptsMade,
      attempts: job.opts.attempts ?? 1,
    })
  }
}
