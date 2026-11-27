/**
 * U10：对账器（真实 MySQL qiyegd_test + 真实 bull 队列，Redis 独立 DB 与前缀）。
 */
import { BullModule, getQueueToken } from '@nestjs/bull'
import { ScheduleModule, SchedulerRegistry } from '@nestjs/schedule'
import { TestingModule } from '@nestjs/testing'
import { Job, Queue } from 'bull'
import mysql from 'mysql2/promise'
import { EntityManager } from 'typeorm'

import { AttemptStatus, ExecutionStatus, TicketEventType, TicketStatus } from '~/modules/resource-ticket/domain/ticket-status'
import { provisionQueueOptions } from '~/modules/resource-ticket/queue/provision-queue.module'
import { ProvisionQueueService } from '~/modules/resource-ticket/queue/provision-queue.service'
import { PROVISION_JOB, PROVISION_QUEUE, ProvisionJobData } from '~/modules/resource-ticket/resource-ticket.constants'
import { TicketEventService } from '~/modules/resource-ticket/services/ticket-event.service'
import {
  ProvisionReconcilerService,
  ReconcileAction,
  ReconcileReport,
  REPEATED_INTERRUPTION_CODE,
} from '~/modules/resource-ticket/worker/provision-reconciler.service'

import { createTicketTestingModule, testConfig } from '../support/test-app'
import { openTestConnection, resetTicketTables } from '../support/test-db'
import { TEST_QUEUE_PREFIX, testRedisOptions } from '../support/test-redis'
import { insertAttempt, insertExecution, insertTicket, USERS } from '../support/ticket-fixtures'

const cfg = testConfig({ queuePrefix: TEST_QUEUE_PREFIX })

describe('对账器（U10）', () => {
  let moduleRef: TestingModule
  let conn: mysql.Connection
  let queue: Queue<ProvisionJobData>
  let reconciler: ProvisionReconcilerService

  /** 构造开通中工单与指定状态的执行轮次；ageSeconds 为 updated_at 距今秒数 */
  async function candidate(options: {
    status?: ExecutionStatus
    failedAttempts?: number
    ageSeconds?: number
    leaseOffsetMs?: number | null
    nextRetryAgoSeconds?: number
    lastErrorCode?: string
  } = {}): Promise<{ ticketId: number, executionId: number }> {
    const ticketId = await insertTicket(conn, { applicant: USERS.aEmp1, status: TicketStatus.PROVISIONING, currentRound: 1 })
    const executionId = await insertExecution(conn, {
      ticketId,
      status: options.status ?? ExecutionStatus.QUEUED,
      failedAttempts: options.failedAttempts ?? 0,
      leaseOwner: options.leaseOffsetMs === undefined || options.leaseOffsetMs === null ? null : 'some-host:1:aaaaaa:0123456789ab',
      leaseOffsetMs: options.leaseOffsetMs ?? null,
    })
    await conn.query(
      'UPDATE res_ticket_execution SET last_error_code = ?, last_error_message = ?, next_retry_at = IF(? IS NULL, NULL, DATE_SUB(NOW(3), INTERVAL ? SECOND)), updated_at = DATE_SUB(NOW(6), INTERVAL ? SECOND) WHERE id = ?',
      [
        options.lastErrorCode ?? null,
        options.lastErrorCode ? `${options.lastErrorCode}：模拟失败` : null,
        options.nextRetryAgoSeconds ?? null,
        options.nextRetryAgoSeconds ?? 0,
        options.ageSeconds ?? 60,
        executionId,
      ],
    )
    return { ticketId, executionId }
  }

  async function failedJob(executionId: number): Promise<Job<ProvisionJobData>> {
    await queue.add(PROVISION_JOB, { executionId }, { jobId: `exec-${executionId}`, attempts: 1 })
    const active: Job<ProvisionJobData> = await (queue as unknown as { getNextJob: () => Promise<Job<ProvisionJobData>> }).getNextJob()
    await active.moveToFailed({ message: '模拟 bull 放弃' })
    expect(await active.getState()).toBe('failed')
    return active
  }

  async function events(ticketId: number): Promise<mysql.RowDataPacket[]> {
    const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT event_type, actor_type, detail FROM res_ticket_event WHERE ticket_id = ? ORDER BY id', [ticketId])
    return rows
  }

  async function row(table: string, id: number): Promise<mysql.RowDataPacket> {
    const [rows] = await conn.query<mysql.RowDataPacket[]>(`SELECT * FROM \`${table}\` WHERE id = ?`, [id])
    return rows[0]
  }

  const actionOf = (report: ReconcileReport, executionId: number) => report.results.find(result => result.executionId === executionId)?.action

  beforeAll(async () => {
    conn = await openTestConnection()
    moduleRef = await createTicketTestingModule(
      [TicketEventService, ProvisionQueueService, ProvisionReconcilerService],
      {
        config: cfg,
        imports: [
          ScheduleModule.forRoot(),
          BullModule.registerQueue({ name: PROVISION_QUEUE, ...provisionQueueOptions(testRedisOptions(), cfg) }),
        ],
      },
    )
    queue = moduleRef.get(getQueueToken(PROVISION_QUEUE))
    reconciler = moduleRef.get(ProvisionReconcilerService)
  })

  beforeEach(async () => {
    await resetTicketTables(conn)
    await queue.obliterate({ force: true })
  })

  afterAll(async () => {
    await queue.obliterate({ force: true })
    await resetTicketTables(conn)
    await moduleRef.close()
    await conn.end()
  })

  it('covers AE9：QUEUED 轮次超过最小年龄且队列中没有 job 时补投，并写系统补投事件；再次扫描视为健康', async () => {
    const { ticketId, executionId } = await candidate()

    const report = await reconciler.reconcile()

    expect(actionOf(report, executionId)).toBe(ReconcileAction.REQUEUED)
    const job = await queue.getJob(`exec-${executionId}`)
    expect(await job.getState()).toBe('waiting')
    expect(job.opts.attempts).toBe(3)
    const [event] = await events(ticketId)
    expect(event).toMatchObject({ event_type: TicketEventType.EXECUTION_REQUEUED, actor_type: 'SYSTEM' })
    expect(event.detail).toMatchObject({ previousJobState: 'missing', remainingAttempts: 3 })

    // 补投刷新了 updated_at，且 job 处于 waiting：下一次扫描不再处理
    expect(actionOf(await reconciler.reconcile(), executionId)).toBeUndefined()
    await conn.query('UPDATE res_ticket_execution SET updated_at = DATE_SUB(NOW(6), INTERVAL 60 SECOND) WHERE id = ?', [executionId])
    expect(actionOf(await reconciler.reconcile(), executionId)).toBe(ReconcileAction.HEALTHY)
    expect(await events(ticketId)).toHaveLength(1)
  })

  it.each(['waiting', 'delayed'])('队列中 job 处于 %s 时扫描不做任何事', async (state) => {
    const { ticketId, executionId } = await candidate()
    await queue.add(PROVISION_JOB, { executionId }, { jobId: `exec-${executionId}`, attempts: 3, ...(state === 'delayed' ? { delay: 60_000 } : {}) })

    expect(actionOf(await reconciler.reconcile(), executionId)).toBe(ReconcileAction.HEALTHY)

    expect(await (await queue.getJob(`exec-${executionId}`)).getState()).toBe(state)
    expect(await events(ticketId)).toEqual([])
  })

  it('轮次已有 2 次失败尝试且 job 处于 failed：删除旧 job 并以 attempts=1 补投', async () => {
    const { ticketId, executionId } = await candidate({ status: ExecutionStatus.RETRY_WAIT, failedAttempts: 2, nextRetryAgoSeconds: 60, lastErrorCode: 'PROVIDER_UNAVAILABLE' })
    await failedJob(executionId)

    expect(actionOf(await reconciler.reconcile(), executionId)).toBe(ReconcileAction.REQUEUED)

    const job = await queue.getJob(`exec-${executionId}`)
    expect(await job.getState()).toBe('waiting')
    expect(job.opts.attempts).toBe(1)
    expect((await events(ticketId))[0].detail).toMatchObject({ previousJobState: 'failed', remainingAttempts: 1, executionStatus: 'RETRY_WAIT' })
  })

  it('轮次已有 3 次失败尝试且 job 缺失：轮次与工单被置为失败，不再补投', async () => {
    const { ticketId, executionId } = await candidate({ status: ExecutionStatus.RETRY_WAIT, failedAttempts: 3, nextRetryAgoSeconds: 60, lastErrorCode: 'PROVIDER_UNAVAILABLE' })

    expect(actionOf(await reconciler.reconcile(), executionId)).toBe(ReconcileAction.FAILED)

    expect(await queue.getJob(`exec-${executionId}`)).toBeNull()
    expect(await row('res_ticket_execution', executionId)).toMatchObject({ status: ExecutionStatus.FAILED, last_error_code: 'PROVIDER_UNAVAILABLE' })
    expect(await row('res_ticket', ticketId)).toMatchObject({ status: TicketStatus.PROVISION_FAILED, last_error_code: 'PROVIDER_UNAVAILABLE' })
    expect((await events(ticketId)).map(event => [event.event_type, event.actor_type])).toEqual([[TicketEventType.EXECUTION_FAILED, 'SYSTEM']])
  })

  it('轮次已有 3 次中断尝试且 job 处于 failed：轮次与工单被置为失败（执行器反复中断），不再补投', async () => {
    const { ticketId, executionId } = await candidate({ status: ExecutionStatus.RUNNING, leaseOffsetMs: -30_000 })
    for (const attemptNo of [1, 2, 3])
      await insertAttempt(conn, { executionId, ticketId, attemptNo, status: AttemptStatus.INTERRUPTED, workerId: 'crashy-host:1:aaaaaa' })
    await failedJob(executionId)

    expect(actionOf(await reconciler.reconcile(), executionId)).toBe(ReconcileAction.FAILED)

    expect(await (await queue.getJob(`exec-${executionId}`)).getState()).toBe('failed')
    expect(await row('res_ticket_execution', executionId)).toMatchObject({ status: ExecutionStatus.FAILED, last_error_code: REPEATED_INTERRUPTION_CODE, lease_owner: null })
    const ticket = await row('res_ticket', ticketId)
    expect(ticket).toMatchObject({ status: TicketStatus.PROVISION_FAILED, last_error_code: REPEATED_INTERRUPTION_CODE })
    expect(ticket.last_error_message).toContain('执行器反复中断')
  })

  it('2 次中断加 1 个租约已过期的执行中尝试同样计为 3 次中断：置失败并把遗留尝试标为中断', async () => {
    const { ticketId, executionId } = await candidate({ status: ExecutionStatus.RUNNING, leaseOffsetMs: -30_000 })
    await insertAttempt(conn, { executionId, ticketId, attemptNo: 1, status: AttemptStatus.INTERRUPTED, workerId: 'crashy-host:1:aaaaaa' })
    await insertAttempt(conn, { executionId, ticketId, attemptNo: 2, status: AttemptStatus.INTERRUPTED, workerId: 'crashy-host:1:aaaaaa' })
    const leftover = await insertAttempt(conn, { executionId, ticketId, attemptNo: 3, status: AttemptStatus.RUNNING, workerId: 'crashy-host:1:aaaaaa' })

    expect(actionOf(await reconciler.reconcile(), executionId)).toBe(ReconcileAction.FAILED)

    expect((await row('res_ticket_attempt', leftover)).status).toBe(AttemptStatus.INTERRUPTED)
    expect((await events(ticketId)).map(event => event.event_type)).toEqual([TicketEventType.ATTEMPT_INTERRUPTED, TicketEventType.EXECUTION_FAILED])
  })

  it('年龄小于阈值、租约未过期或 RETRY_WAIT 的 next_retry_at 未超过阈值的轮次不被处理', async () => {
    const young = await candidate({ ageSeconds: 5 })
    const leased = await candidate({ status: ExecutionStatus.RUNNING, leaseOffsetMs: 5_000 })
    const retryingSoon = await candidate({ status: ExecutionStatus.RETRY_WAIT, failedAttempts: 1, nextRetryAgoSeconds: 5, ageSeconds: 120 })

    const report = await reconciler.reconcile()

    for (const { ticketId, executionId } of [young, leased, retryingSoon]) {
      expect(actionOf(report, executionId)).toBeUndefined()
      expect(await queue.getJob(`exec-${executionId}`)).toBeNull()
      expect(await events(ticketId)).toEqual([])
    }
  })

  it('工单已不在本轮开通中时只关闭执行轮次，不改动工单', async () => {
    const { ticketId, executionId } = await candidate()
    await conn.query('UPDATE res_ticket SET status = ? WHERE id = ?', [TicketStatus.PROVISION_FAILED, ticketId])
    const before = await row('res_ticket', ticketId)

    expect(actionOf(await reconciler.reconcile(), executionId)).toBe(ReconcileAction.FAILED)

    expect((await row('res_ticket_execution', executionId)).status).toBe(ExecutionStatus.FAILED)
    expect(await row('res_ticket', ticketId)).toEqual(before)
    expect(await queue.getJob(`exec-${executionId}`)).toBeNull()
  })

  it('单次扫描受批量上限约束，其余候选留待下次', async () => {
    const created = [await candidate(), await candidate(), await candidate()]
    const limited = new ProvisionReconcilerService(
      moduleRef.get(EntityManager),
      moduleRef.get(TicketEventService),
      moduleRef.get(ProvisionQueueService),
      moduleRef.get(SchedulerRegistry),
      { ...cfg, reconcileBatchSize: 2 },
    )

    const first = await limited.reconcile()
    expect(first.scanned).toBe(2)
    expect(first.results.map(result => result.executionId)).toEqual(created.slice(0, 2).map(item => item.executionId))
    const second = await limited.reconcile()
    expect(second.results.map(result => result.executionId)).toEqual([created[2].executionId])
  })
})
