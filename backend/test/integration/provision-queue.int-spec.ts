/**
 * U7：开通队列注册与投递（真实 bull 4.16.5 + 隔离环境 Redis 独立 DB/前缀）。
 */
import { BullModule, getQueueToken } from '@nestjs/bull'
import { Test, TestingModule } from '@nestjs/testing'
import { Job, Queue } from 'bull'

import { provisionQueueOptions } from '~/modules/resource-ticket/queue/provision-queue.module'
import { ProvisionQueueService } from '~/modules/resource-ticket/queue/provision-queue.service'
import { RES_TICKET_CONFIG } from '~/modules/resource-ticket/resource-ticket.config'
import { PROVISION_JOB, PROVISION_QUEUE, ProvisionJobData } from '~/modules/resource-ticket/resource-ticket.constants'

import { testConfig } from '../support/test-app'
import { TEST_QUEUE_PREFIX, testRedisOptions } from '../support/test-redis'

const BACKOFF_MS = 300

describe('开通队列注册与投递（U7）', () => {
  let moduleRef: TestingModule
  let service: ProvisionQueueService
  let queue: Queue<ProvisionJobData>

  beforeAll(async () => {
    const cfg = testConfig({ backoffMs: BACKOFF_MS, queuePrefix: TEST_QUEUE_PREFIX })
    moduleRef = await Test.createTestingModule({
      imports: [BullModule.registerQueue({ name: PROVISION_QUEUE, ...provisionQueueOptions(testRedisOptions(), cfg) })],
      providers: [{ provide: RES_TICKET_CONFIG, useValue: cfg }, ProvisionQueueService],
    }).compile()
    service = moduleRef.get(ProvisionQueueService)
    queue = moduleRef.get(getQueueToken(PROVISION_QUEUE))
    await queue.obliterate({ force: true })
  })

  afterAll(async () => {
    await queue.obliterate({ force: true })
    await moduleRef.close()
  })

  it('同一执行轮次连续投递两次，队列中只有 1 个 job', async () => {
    const first = await service.enqueue(101)
    const second = await service.enqueue(101)
    expect(first).toBe('exec-101')
    expect(second).toBe('exec-101')
    const waiting = await queue.getWaiting()
    expect(waiting.filter(job => job.data.executionId === 101)).toHaveLength(1)
  })

  it('job 选项包含 attempts、指数退避与保留策略，jobId 为 exec-<id>', async () => {
    await service.enqueue(102, 2)
    const job = await queue.getJob('exec-102')
    expect(job.name).toBe(PROVISION_JOB)
    expect(job.opts).toMatchObject({
      jobId: 'exec-102',
      attempts: 2,
      backoff: { type: 'exponential', delay: BACKOFF_MS },
      removeOnComplete: 200,
      removeOnFail: 500,
    })
  })

  it('ensureRequeued：job 处于 waiting 时不重复加入', async () => {
    await service.enqueue(103)
    expect(await service.ensureRequeued(103, 3)).toEqual({ action: 'healthy', previousState: 'waiting' })
    expect((await queue.getWaiting()).filter(job => job.data.executionId === 103)).toHaveLength(1)
  })

  it('ensureRequeued：job 已 completed 时删除旧 job 并以剩余次数重新加入', async () => {
    await queue.obliterate({ force: true })
    await service.enqueue(104)
    // 与真实消费相同：先取到 active，再标记完成
    const active: Job<ProvisionJobData> = await (queue as unknown as { getNextJob: () => Promise<Job<ProvisionJobData>> }).getNextJob()
    expect(active.id).toBe('exec-104')
    await active.moveToCompleted('done')
    expect(await active.getState()).toBe('completed')

    expect(await service.ensureRequeued(104, 1)).toEqual({ action: 'requeued', previousState: 'completed' })
    const requeued = await queue.getJob('exec-104')
    expect(await requeued.getState()).toBe('waiting')
    expect(requeued.opts.attempts).toBe(1)
  })

  it('ensureRequeued：job 缺失时直接补投', async () => {
    expect(await service.ensureRequeued(105, 3)).toEqual({ action: 'requeued', previousState: 'missing' })
    expect(await service.jobState(105)).toBe('waiting')
  })

  it('经由真实 bull 失败链路复证：attemptsMade 依次为 0/1/2，重试延迟约 1×与 3×基数，第 3 次失败后进入 failed', async () => {
    await queue.obliterate({ force: true })
    const calls: { at: number, attemptsMade: number }[] = []
    const failedFinally = new Promise<Job<ProvisionJobData>>((resolve) => {
      queue.on('failed', (job) => {
        if (job.data.executionId === 106 && job.attemptsMade >= 3)
          resolve(job)
      })
    })
    queue.process(PROVISION_JOB, async (job: Job<ProvisionJobData>) => {
      calls.push({ at: Date.now(), attemptsMade: job.attemptsMade })
      throw new Error('模拟开通失败')
    })

    await service.enqueue(106, 3)
    const job = await failedFinally

    expect(calls.map(call => call.attemptsMade)).toEqual([0, 1, 2])
    expect(job.attemptsMade).toBe(3)
    expect(await job.getState()).toBe('failed')
    // 指数退避：round((2^1 − 1) × 300) = 300ms，round((2^2 − 1) × 300) = 900ms（允许调度误差）
    expect(calls[1].at - calls[0].at).toBeGreaterThanOrEqual(BACKOFF_MS * 0.9)
    expect(calls[2].at - calls[1].at).toBeGreaterThanOrEqual(BACKOFF_MS * 3 * 0.9)
  })
})
