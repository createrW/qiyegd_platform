/**
 * U10：对账器（真实 MySQL qiyegd_test + 真实 bull 队列，Redis 独立 DB 与前缀）。
 */
import { BullModule, getQueueToken } from '@nestjs/bull'
import { Logger } from '@nestjs/common'
import { ScheduleModule, SchedulerRegistry } from '@nestjs/schedule'
import { TestingModule } from '@nestjs/testing'
import { Job, Queue } from 'bull'
import mysql from 'mysql2/promise'
import { EntityManager, QueryFailedError } from 'typeorm'

import { AttemptStatus, ExecutionStatus, TicketEventType, TicketStatus } from '~/modules/resource-ticket/domain/ticket-status'
import { provisionQueueOptions } from '~/modules/resource-ticket/queue/provision-queue.module'
import { ProvisionQueueService } from '~/modules/resource-ticket/queue/provision-queue.service'
import { RedisOpFailedError, RedisOpTimeoutError } from '~/modules/resource-ticket/queue/redis-timeout'
import { PROVISION_JOB, PROVISION_QUEUE, ProvisionJobData } from '~/modules/resource-ticket/resource-ticket.constants'
import { TicketEventService } from '~/modules/resource-ticket/services/ticket-event.service'
import { CloudProvider, ProvisionedInstance } from '~/modules/resource-ticket/worker/cloud-provider.client'
import { ExecuteOutcome, ProvisionExecutorService } from '~/modules/resource-ticket/worker/provision-executor.service'
import {
  ORPHANED_EXECUTION_CODE,
  ProvisionReconcilerService,
  RECONCILE_INTERVAL_NAME,
  RECONCILE_REQUEUE_LIMIT_CODE,
  ReconcileAction,
  ReconcileReport,
  REPEATED_INTERRUPTION_CODE,
} from '~/modules/resource-ticket/worker/provision-reconciler.service'

import { createTicketTestingModule, testConfig } from '../support/test-app'
import { openTestConnection, resetTicketTables } from '../support/test-db'
import { TEST_QUEUE_PREFIX, testRedisOptions } from '../support/test-redis'
import { insertAttempt, insertExecution, insertTicket, USERS } from '../support/ticket-fixtures'

const cfg = testConfig({ queuePrefix: TEST_QUEUE_PREFIX, redisOpTimeoutMs: 1000 })

/** 立即成功的 provider：表征压力用例不关心云厂商的时延 */
class InstantProvider extends CloudProvider {
  async createInstance(): Promise<ProvisionedInstance> {
    return { instanceId: 'i-00000000000000cc', privateIp: '10.0.0.10', existing: false }
  }
}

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

  describe('逐行隔离、补投上限与公平轮转（计划 003 U4）', () => {
    let lines: string[]

    beforeEach(() => {
      lines = []
      for (const level of ['log', 'warn', 'error'] as const) {
        jest.spyOn(Logger.prototype, level).mockImplementation((message: unknown) => {
          lines.push(String(message))
        })
      }
    })

    afterEach(() => jest.restoreAllMocks())

    /** 让行重新超过最小年龄：每处理一行都会刷新它的 updated_at（U1 已核实） */
    async function age(executionId: number): Promise<void> {
      await conn.query('UPDATE res_ticket_execution SET updated_at = DATE_SUB(NOW(6), INTERVAL 60 SECOND) WHERE id = ?', [executionId])
    }

    const structured = (event: string) => lines.filter(line => line.startsWith(`event=${event} `))

    it('covers AE7：编号最小的候选恒定抛普通错误时，同一次扫描里其余候选照常处理；连续 5 次后它退出候选集，quarantined 只记一次', async () => {
      const poison = await candidate()
      const others = [await candidate(), await candidate()]
      const queueService = moduleRef.get(ProvisionQueueService)
      const realEnsure = queueService.ensureRequeued.bind(queueService)
      jest.spyOn(queueService, 'ensureRequeued').mockImplementation(async (executionId, attempts) => {
        if (executionId === poison.executionId)
          throw new TypeError('模拟坏数据')
        return realEnsure(executionId, attempts)
      })

      const first = await reconciler.reconcile()
      expect(actionOf(first, poison.executionId)).toBe(ReconcileAction.ERROR)
      for (const other of others)
        expect(actionOf(first, other.executionId)).toBe(ReconcileAction.REQUEUED)
      expect((await row('res_ticket_execution', poison.executionId)).reconcile_failures).toBe(1)

      for (let scan = 2; scan <= 5; scan++) {
        await age(poison.executionId)
        const report = await reconciler.reconcile()
        expect(actionOf(report, poison.executionId)).toBe(scan < 5 ? ReconcileAction.ERROR : ReconcileAction.QUARANTINED)
      }
      expect((await row('res_ticket_execution', poison.executionId)).reconcile_failures).toBe(5)

      await age(poison.executionId)
      const afterQuarantine = await reconciler.reconcile()
      expect(actionOf(afterQuarantine, poison.executionId)).toBeUndefined()
      expect(structured('reconcile.quarantined')).toHaveLength(1)
      expect(structured('reconcile.row_failed')).toHaveLength(5)
    })

    it('第 k 行抛 Redis 操作错误（非超时）时结束本次扫描：已处理行的结果保留，任何行的计数都不变', async () => {
      const rows = [await candidate(), await candidate(), await candidate()]
      const queueService = moduleRef.get(ProvisionQueueService)
      const realEnsure = queueService.ensureRequeued.bind(queueService)
      jest.spyOn(queueService, 'ensureRequeued').mockImplementation(async (executionId, attempts) => {
        if (executionId === rows[1].executionId)
          throw new RedisOpFailedError(`ensureRequeued(${executionId})`, new Error('read ECONNRESET'))
        return realEnsure(executionId, attempts)
      })

      const report = await reconciler.reconcile()

      expect(report.aborted).toEqual({ executionId: rows[1].executionId, reason: expect.stringContaining('ECONNRESET') })
      expect(actionOf(report, rows[0].executionId)).toBe(ReconcileAction.REQUEUED)
      expect(actionOf(report, rows[2].executionId)).toBeUndefined()
      for (const { executionId } of rows)
        expect((await row('res_ticket_execution', executionId)).reconcile_failures).toBe(0)
      expect(structured('reconcile.scan_aborted')).toEqual([expect.stringContaining(`executionId=${rows[1].executionId} errorClass=RedisOpFailedError `)])
    })

    it('第 k 行抛数据库连接类错误时同样结束本次扫描且不计数', async () => {
      const rows = [await candidate(), await candidate()]
      const eventService = moduleRef.get(TicketEventService)
      const realAppend = eventService.append.bind(eventService)
      jest.spyOn(eventService, 'append').mockImplementation(async (manager, input) => {
        if (input.executionId === rows[0].executionId)
          throw Object.assign(new Error('Connection lost: The server closed the connection.'), { code: 'PROTOCOL_CONNECTION_LOST', fatal: true })
        return realAppend(manager, input)
      })

      const report = await reconciler.reconcile()

      expect(report.aborted?.executionId).toBe(rows[0].executionId)
      expect(report.results).toEqual([])
      for (const { executionId } of rows)
        expect((await row('res_ticket_execution', executionId)).reconcile_failures).toBe(0)
    })

    it.each([['ER_LOCK_DEADLOCK', 1213], ['ER_LOCK_WAIT_TIMEOUT', 1205]] as const)(
      '补投之后、写事件之前抛 %s：该行跳过且不计数，其余行照常处理；队列里只有一个该轮的任务，下一次扫描判为健康，这次补投没有事件',
      async (code, errno) => {
        const rows = [await candidate(), await candidate(), await candidate()]
        const target = rows[1]
        const eventService = moduleRef.get(TicketEventService)
        const realAppend = eventService.append.bind(eventService)
        const appendSpy = jest.spyOn(eventService, 'append').mockImplementation(async (manager, input) => {
          if (input.executionId === target.executionId && input.eventType === TicketEventType.EXECUTION_REQUEUED)
            throw new QueryFailedError('INSERT INTO `res_ticket_event` ...', [], Object.assign(new Error(code), { code, errno }))
          return realAppend(manager, input)
        })

        const first = await reconciler.reconcile()
        expect(actionOf(first, target.executionId)).toBe(ReconcileAction.DEFERRED)
        expect(actionOf(first, rows[0].executionId)).toBe(ReconcileAction.REQUEUED)
        expect(actionOf(first, rows[2].executionId)).toBe(ReconcileAction.REQUEUED)
        expect(await row('res_ticket_execution', target.executionId)).toMatchObject({ reconcile_failures: 0, requeue_count: 0 })
        // 入队发生在回滚之前：任务号确定，所以队列里恰好有一个该轮的任务
        expect(await (await queue.getJob(`exec-${target.executionId}`)).getState()).toBe('waiting')
        expect(structured('reconcile.row_deferred')).toEqual([expect.stringContaining(`executionId=${target.executionId} errorCode=${code} `)])

        appendSpy.mockRestore()
        const second = await reconciler.reconcile()
        expect(actionOf(second, target.executionId)).toBe(ReconcileAction.HEALTHY)
        // 已知限制（KTD9）：回滚的那次补投不留补投事件，也不计入补投次数
        expect(await events(target.ticketId)).toEqual([])
        expect((await row('res_ticket_execution', target.executionId)).requeue_count).toBe(0)
      },
    )

    it('covers AE8：任务每次补投后都会丢失时，补投 5 次后下一次对账按 RECONCILE_REQUEUE_LIMIT 失败收尾，此后不再写补投事件', async () => {
      const { ticketId, executionId } = await candidate()
      for (let requeue = 1; requeue <= 5; requeue++) {
        expect(actionOf(await reconciler.reconcile(), executionId)).toBe(ReconcileAction.REQUEUED)
        expect((await row('res_ticket_execution', executionId)).requeue_count).toBe(requeue)
        // 任务再次丢失，并让该行重新超过最小年龄
        await (await queue.getJob(`exec-${executionId}`)).remove()
        await age(executionId)
      }

      expect(actionOf(await reconciler.reconcile(), executionId)).toBe(ReconcileAction.FAILED)
      expect(await row('res_ticket_execution', executionId)).toMatchObject({ status: ExecutionStatus.FAILED, last_error_code: RECONCILE_REQUEUE_LIMIT_CODE })
      expect(await row('res_ticket', ticketId)).toMatchObject({ status: TicketStatus.PROVISION_FAILED, last_error_code: RECONCILE_REQUEUE_LIMIT_CODE })
      const types = (await events(ticketId)).map(event => event.event_type)
      expect(types.filter(type => type === TicketEventType.EXECUTION_REQUEUED)).toHaveLength(5)
      expect(types.at(-1)).toBe(TicketEventType.EXECUTION_FAILED)

      await age(executionId)
      expect(actionOf(await reconciler.reconcile(), executionId)).toBeUndefined()
      expect((await events(ticketId)).filter(event => event.event_type === TicketEventType.EXECUTION_REQUEUED)).toHaveLength(5)
    })

    it('60 个健康候选加 1 个需要补投的候选（编号最大），单批 50：两次扫描内该候选被补投', async () => {
      for (let index = 0; index < 60; index++) {
        const { executionId } = await candidate()
        await queue.add(PROVISION_JOB, { executionId }, { jobId: `exec-${executionId}` })
      }
      const needsRequeue = await candidate()

      const first = await reconciler.reconcile()
      expect(first.scanned).toBe(50)
      expect(actionOf(first, needsRequeue.executionId)).toBeUndefined()

      const second = await reconciler.reconcile()
      expect(actionOf(second, needsRequeue.executionId)).toBe(ReconcileAction.REQUEUED)
    }, 60_000)

    it('对账失败过 2 次的行随后补投成功时，失败计数回到 0', async () => {
      const { executionId } = await candidate()
      const ensureSpy = jest.spyOn(moduleRef.get(ProvisionQueueService), 'ensureRequeued').mockRejectedValue(new TypeError('模拟坏数据'))
      for (let attempt = 1; attempt <= 2; attempt++) {
        expect(actionOf(await reconciler.reconcile(), executionId)).toBe(ReconcileAction.ERROR)
        await age(executionId)
      }
      expect((await row('res_ticket_execution', executionId)).reconcile_failures).toBe(2)

      ensureSpy.mockRestore()
      expect(actionOf(await reconciler.reconcile(), executionId)).toBe(ReconcileAction.REQUEUED)
      expect(await row('res_ticket_execution', executionId)).toMatchObject({ reconcile_failures: 0, requeue_count: 1 })
    })

    it('扫描统计：最近一次扫描与最近一次未提前结束的扫描分别保留，每次扫描输出 reconcile.scan', async () => {
      await candidate()
      await reconciler.reconcile()
      const afterSuccess = reconciler.scanStats()
      expect(afterSuccess.last).toMatchObject({ scanned: 1, requeued: 1, aborted: false })
      expect(afterSuccess.lastSuccessful).toEqual(afterSuccess.last)

      await candidate()
      jest.spyOn(moduleRef.get(ProvisionQueueService), 'ensureRequeued').mockRejectedValue(new RedisOpTimeoutError('ensureRequeued(stats)', 1000))
      await reconciler.reconcile()
      const afterAbort = reconciler.scanStats()
      expect(afterAbort.last).toMatchObject({ scanned: 1, requeued: 0, aborted: true })
      expect(afterAbort.lastSuccessful).toEqual(afterSuccess.lastSuccessful)

      expect(structured('reconcile.scan')).toEqual([
        expect.stringMatching(/^event=reconcile\.scan durationMs=\d+ aborted=false deferred=0 errors=0 failed=0 healthy=0 quarantined=0 requeued=1 scanned=1 src=ProvisionReconcilerService$/),
        expect.stringMatching(/^event=reconcile\.scan durationMs=\d+ aborted=true deferred=0 errors=0 failed=0 healthy=0 quarantined=0 requeued=0 scanned=1 src=ProvisionReconcilerService$/),
      ])
    })
  })

  it('计划 003 U5 表征压力：同一工单的旧轮次孤儿关闭与当前轮次开通成功并发 20 次，结果一致且没有未处理的死锁错误', async () => {
    const executor = new ProvisionExecutorService(moduleRef.get(EntityManager), moduleRef.get(TicketEventService), new InstantProvider(), cfg, 'stress-host:1:aaaaaa')
    for (let index = 0; index < 20; index++) {
      const ticketId = await insertTicket(conn, { applicant: USERS.aEmp1, status: TicketStatus.PROVISIONING, currentRound: 2 })
      const orphanId = await insertExecution(conn, { ticketId, roundNo: 1, status: ExecutionStatus.RETRY_WAIT, failedAttempts: 1 })
      const currentId = await insertExecution(conn, { ticketId, roundNo: 2 })
      // 旧轮次超过最小年龄且重试时间已过，成为对账候选；当前轮次刚创建，不是候选
      await conn.query(
        'UPDATE res_ticket_execution SET updated_at = DATE_SUB(NOW(6), INTERVAL 60 SECOND), next_retry_at = DATE_SUB(NOW(3), INTERVAL 60 SECOND) WHERE id = ?',
        [orphanId],
      )

      // 任一侧抛出（例如未处理的 1213）都会让 Promise.all 失败
      const [report, outcome] = await Promise.all([
        reconciler.reconcile(),
        executor.execute({ executionId: currentId, attemptsMade: 0, attempts: 3 }),
      ])

      expect(outcome).toBe(ExecuteOutcome.SUCCEEDED)
      expect(actionOf(report, orphanId)).toBe(ReconcileAction.FAILED)
      expect(await row('res_ticket_execution', orphanId)).toMatchObject({ status: ExecutionStatus.FAILED, last_error_code: ORPHANED_EXECUTION_CODE })
      expect(await row('res_ticket_execution', currentId)).toMatchObject({ status: ExecutionStatus.SUCCEEDED })
      expect(await row('res_ticket', ticketId)).toMatchObject({ status: TicketStatus.PROVISIONED, current_execution_id: currentId })
    }
  }, 60_000)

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

  it('两个对账器实例拿到同一批候选后并发处理（等同两个 worker 副本）：每个候选恰好补投一次、恰好一条补投事件', async () => {
    const created = [await candidate(), await candidate(), await candidate(), await candidate()]
    const otherReplica = new ProvisionReconcilerService(
      moduleRef.get(EntityManager),
      moduleRef.get(TicketEventService),
      moduleRef.get(ProvisionQueueService),
      moduleRef.get(SchedulerRegistry),
      cfg,
    )

    // 下面靠 performance_schema 观察锁等待（MySQL 8 默认开启）；没开时在这里失败，而不是在后面误报成对账器的问题
    const [settings] = await conn.query<mysql.RowDataPacket[]>('SELECT @@performance_schema AS enabled')
    expect(Number(settings[0].enabled)).toBe(1)

    // 测试连接先锁住第一条候选：两次扫描都已取得完整的候选清单并卡在同一行上，之后才放行，
    // 保证两边确实面对同一批候选，而不是一先一后错开
    await conn.beginTransaction()
    await conn.query('SELECT id FROM res_ticket_execution WHERE id = ? FOR UPDATE', [created[0].executionId])
    const progress = { settled: false }
    const scans = Promise.all([reconciler.reconcile(), otherReplica.reconcile()]).finally(() => {
      progress.settled = true
    })
    let waiting = 0
    let scanError: unknown
    try {
      const startedAt = Date.now()
      while (waiting < 2 && !progress.settled && Date.now() - startedAt < 10_000) {
        await new Promise(resolve => setTimeout(resolve, 50))
        // 只数被本连接持有的锁挡住的事务。不查 information_schema.innodb_trx：它的快照要距上次读取超过 0.1 秒才刷新，
        // 轮询间隔比这短时会一直读到第一次的旧值，晚一步进入等待的那次扫描就永远数不到
        const [rows] = await conn.query<mysql.RowDataPacket[]>(
          `SELECT COUNT(DISTINCT w.REQUESTING_ENGINE_TRANSACTION_ID) AS n
             FROM performance_schema.data_lock_waits w
             JOIN performance_schema.threads t ON t.THREAD_ID = w.BLOCKING_THREAD_ID
            WHERE t.PROCESSLIST_ID = CONNECTION_ID()`,
        )
        waiting = Number(rows[0].n)
      }
    }
    finally {
      await conn.rollback()
      // 无论前面是否出错，都等两次扫描结束再离开用例，避免它们在数据被清理之后继续写库
      await scans.catch((error) => {
        scanError = error
      })
    }
    // 扫描自己报错时先把它抛出来，免得被下面“等锁的事务不足 2 个”的断言盖住真正的原因
    if (scanError)
      throw scanError
    // 两次扫描都卡在被锁住的第一条候选上；对账器若不在行锁内复核，这里就不成立
    expect(waiting).toBe(2)
    const reports = await scans

    expect(reports.map(report => report.scanned)).toEqual([created.length, created.length])
    for (const { ticketId, executionId } of created) {
      // 后拿到行锁的一方在锁内复核时看到 job 已在队列，判为健康
      expect(reports.map(report => actionOf(report, executionId)).sort()).toEqual([ReconcileAction.HEALTHY, ReconcileAction.REQUEUED])
      expect((await events(ticketId)).map(event => event.event_type)).toEqual([TicketEventType.EXECUTION_REQUEUED])
      // 计划 003 KTD8：补投次数在行锁内的同一事务里加 1，两个副本并发时只加一次
      expect((await row('res_ticket_execution', executionId)).requeue_count).toBe(1)
      expect(await (await queue.getJob(`exec-${executionId}`)).getState()).toBe('waiting')
    }
    expect(await queue.getJobCounts()).toMatchObject({ waiting: created.length, active: 0, delayed: 0 })
  }, 20_000)

  describe('Redis 卡住时的有界等待（计划 002 U3）', () => {
    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

    /** 另一连接对执行轮次行加锁：能立即拿到锁，说明对账事务已回滚并释放了行锁 */
    async function lockNowait(executionId: number): Promise<number> {
      await conn.beginTransaction()
      try {
        const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT id FROM res_ticket_execution WHERE id = ? FOR UPDATE NOWAIT', [executionId])
        return rows.length
      }
      finally {
        await conn.rollback()
      }
    }

    it('covers AE3：补投时 Redis 永不返回，对账在等待上限内结束本次扫描并回滚，行锁随即可得，轮次与事件均未改变', async () => {
      const { ticketId, executionId } = await candidate()
      const before = await row('res_ticket_execution', executionId)
      const hang = jest.spyOn(queue, 'getJob').mockImplementation(() => new Promise<never>(() => {}))
      const startedAt = Date.now()
      const report = await reconciler.reconcile().finally(() => hang.mockRestore())
      const elapsed = Date.now() - startedAt

      expect(report.aborted).toEqual({ executionId, reason: expect.stringContaining(`超过等待上限 ${cfg.redisOpTimeoutMs}ms`) })
      expect(report.results).toEqual([])
      expect(elapsed).toBeGreaterThanOrEqual(cfg.redisOpTimeoutMs - 50)
      expect(elapsed).toBeLessThan(cfg.redisOpTimeoutMs + 2000)
      expect(await lockNowait(executionId)).toBe(1)
      const after = await row('res_ticket_execution', executionId)
      expect(after).toMatchObject({ status: before.status, job_id: before.job_id, updated_at: before.updated_at })
      expect(await events(ticketId)).toEqual([])
    })

    it('首条候选超时即结束本次扫描：其余候选本次未访问 Redis，Redis 恢复后的下一次扫描全部补投', async () => {
      const created = [await candidate(), await candidate(), await candidate()]
      const hang = jest.spyOn(queue, 'getJob').mockImplementation(() => new Promise<never>(() => {}))
      let getJobCalls = 0
      const first = await reconciler.reconcile().finally(() => {
        getJobCalls = hang.mock.calls.length
        hang.mockRestore()
      })

      expect(getJobCalls).toBe(1)
      expect(first.aborted?.executionId).toBe(created[0].executionId)
      expect(first.results).toEqual([])
      const second = await reconciler.reconcile()
      expect(second.aborted).toBeUndefined()
      expect(created.map(item => actionOf(second, item.executionId))).toEqual([ReconcileAction.REQUEUED, ReconcileAction.REQUEUED, ReconcileAction.REQUEUED])
    })

    it('补投命令在超时后才迟到成功：本次不写补投事件；下一次对账判为健康、不重复补投，队列中恰好一个该 jobId 的 job', async () => {
      const { ticketId, executionId } = await candidate()
      const realAdd = queue.add.bind(queue) as (...args: unknown[]) => Promise<Job<ProvisionJobData>>
      let lateAdd: Promise<Job<ProvisionJobData>> | undefined
      const delayed = jest.spyOn(queue, 'add').mockImplementation(((...args: unknown[]) => {
        lateAdd = sleep(cfg.redisOpTimeoutMs + 300).then(() => realAdd(...args))
        return lateAdd
      }) as never)
      const first = await reconciler.reconcile().finally(() => delayed.mockRestore())

      expect(first.aborted?.executionId).toBe(executionId)
      await lateAdd
      // 已知且可接受的审计空缺：补投事务已回滚，迟到成功的 job 没有对应的 EXECUTION_REQUEUED，job_id 与 updated_at 也未刷新；
      // 开通仍按工单幂等键去重，不会重复开通
      expect((await events(ticketId)).map(event => event.event_type)).not.toContain(TicketEventType.EXECUTION_REQUEUED)
      expect(await (await queue.getJob(`exec-${executionId}`))?.getState()).toBe('waiting')

      const second = await reconciler.reconcile()
      expect(actionOf(second, executionId)).toBe(ReconcileAction.HEALTHY)
      expect((await events(ticketId)).map(event => event.event_type)).not.toContain(TicketEventType.EXECUTION_REQUEUED)
      const live = await queue.getJobs(['waiting', 'active', 'delayed', 'paused'])
      expect(live.filter(job => String(job.id) === `exec-${executionId}`)).toHaveLength(1)
    })
  })

  describe('关闭（计划 003 U16）', () => {
    const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
    let lines: string[]

    /** 与模块内对账器共享依赖、只覆盖时间参数的对账器，扫描本身由测试替换以便控制它何时结束 */
    function reconcilerWith(overrides: Partial<typeof cfg>): ProvisionReconcilerService {
      return new ProvisionReconcilerService(
        moduleRef.get(EntityManager),
        moduleRef.get(TicketEventService),
        moduleRef.get(ProvisionQueueService),
        moduleRef.get(SchedulerRegistry),
        { ...cfg, ...overrides },
      )
    }

    beforeEach(() => {
      lines = []
      for (const level of ['log', 'warn', 'error'] as const) {
        jest.spyOn(Logger.prototype, level).mockImplementation((message: unknown) => {
          lines.push(String(message))
        })
      }
    })

    afterEach(() => {
      jest.restoreAllMocks()
      const scheduler = moduleRef.get(SchedulerRegistry)
      if (scheduler.doesExist('interval', RECONCILE_INTERVAL_NAME))
        scheduler.deleteInterval(RECONCILE_INTERVAL_NAME)
    })

    it('进行中的扫描完成后关闭钩子才返回；关闭后定时器已清除，不再启动新扫描', async () => {
      const shutdown = reconcilerWith({ reconcileIntervalMs: 50 })
      let finishScan: () => void = () => {}
      const scan = jest.spyOn(shutdown, 'reconcile').mockImplementation(() => new Promise((resolve) => {
        finishScan = () => resolve({ scanned: 0, results: [] } as never)
      }))
      shutdown.onApplicationBootstrap()
      expect(scan).toHaveBeenCalledTimes(1)

      let closed = false
      const closing = shutdown.beforeApplicationShutdown().then(() => {
        closed = true
      })
      // 超过两个定时周期：钩子仍在等，且没有启动第二次扫描
      await wait(150)
      expect(closed).toBe(false)
      expect(scan).toHaveBeenCalledTimes(1)

      finishScan()
      await closing
      expect(moduleRef.get(SchedulerRegistry).doesExist('interval', RECONCILE_INTERVAL_NAME)).toBe(false)
      await wait(150)
      expect(scan).toHaveBeenCalledTimes(1)
      expect(lines).toContain('event=reconcile.stopped state=scan_finished src=ProvisionReconcilerService')
    })

    it('进行中的扫描超过等待上限时，关闭钩子按时返回并记录 scan_abandoned', async () => {
      const shutdown = reconcilerWith({ reconcileShutdownWaitMs: 200 })
      jest.spyOn(shutdown, 'reconcile').mockImplementation(() => new Promise(() => {}))
      shutdown.onApplicationBootstrap()

      const startedAt = Date.now()
      await shutdown.beforeApplicationShutdown()
      const elapsed = Date.now() - startedAt
      expect(elapsed).toBeGreaterThanOrEqual(190)
      expect(elapsed).toBeLessThan(2000)
      expect(lines).toContain('event=reconcile.stopped state=scan_abandoned timeoutMs=200 src=ProvisionReconcilerService')
    })

    it('空闲时关闭立即返回并记录 idle', async () => {
      const shutdown = reconcilerWith({})
      jest.spyOn(shutdown, 'reconcile').mockImplementation(async () => ({ scanned: 0, results: [] }) as never)
      shutdown.onApplicationBootstrap()
      await wait(20)
      await shutdown.beforeApplicationShutdown()
      expect(lines).toContain('event=reconcile.stopped state=idle src=ProvisionReconcilerService')
    })
  })
})
