/**
 * U9：开通执行服务（真实 MySQL qiyegd_test + 测试进程内的真实模拟云 HTTP 服务）。
 * 直接调用执行服务模拟 bull 的每次运行（attemptsMade 按 bull 语义传入）；bull 自身的重试与退避由 U7 测试覆盖。
 */
import { createServer, Server } from 'node:http'
import { AddressInfo } from 'node:net'

import { BullModule, getQueueToken } from '@nestjs/bull'
import { Logger } from '@nestjs/common'
import { NestFastifyApplication } from '@nestjs/platform-fastify'
import { Test, TestingModule } from '@nestjs/testing'
import { Job, Queue } from 'bull'
import mysql from 'mysql2/promise'
import { EntityManager } from 'typeorm'

import { AttemptStatus, ExecutionStatus, TicketEventType, TicketStatus } from '~/modules/resource-ticket/domain/ticket-status'
import { provisionQueueOptions } from '~/modules/resource-ticket/queue/provision-queue.module'
import { RES_TICKET_CONFIG, ResTicketConfig } from '~/modules/resource-ticket/resource-ticket.config'
import { PROVISION_JOB, PROVISION_QUEUE, ProvisionJobData, provisionJobId, WORKER_ID } from '~/modules/resource-ticket/resource-ticket.constants'
import { TicketEventService } from '~/modules/resource-ticket/services/ticket-event.service'
import {
  CloudProvider,
  CloudProviderClient,
  ProviderError,
  ProviderErrorCode,
  ProvisionedInstance,
  ProvisionRequest,
} from '~/modules/resource-ticket/worker/cloud-provider.client'
import {
  ExecuteOutcome,
  INTERRUPTED_ERROR_CODE,
  ProvisionAttemptError,
  ProvisionExecutorService,
} from '~/modules/resource-ticket/worker/provision-executor.service'
import { ProvisionProcessor } from '~/modules/resource-ticket/worker/provision.processor'

import { MOCK_TOKEN, mockOutcomes, setMockMode, startMockCloud } from '../support/mock-cloud-server'
import { createTicketTestingModule, testConfig } from '../support/test-app'
import { openTestConnection, resetTicketTables } from '../support/test-db'
import { TEST_QUEUE_PREFIX, testRedisOptions } from '../support/test-redis'
import { insertAttempt, insertExecution, insertProvisioningTicket, insertTicket, USERS } from '../support/ticket-fixtures'

const WORKER = 'test-host:101:aaaaaa'
const JOB = { attemptsMade: 0, attempts: 3 }

function deferred<T>() {
  let resolve: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

/** 可控的 provider 替身：调用进入后挂起，直到测试放行 */
class GatedProvider extends CloudProvider {
  readonly entered = deferred<ProvisionRequest>()
  private readonly result = deferred<ProvisionedInstance>()

  async createInstance(request: ProvisionRequest): Promise<ProvisionedInstance> {
    this.entered.resolve(request)
    return this.result.promise
  }

  release(instance: ProvisionedInstance): void {
    this.result.resolve(instance)
  }
}

/** 第一次调用以 503 失败，之后成功：构造"失败一次后成功"的轮次 */
class FailOnceProvider extends CloudProvider {
  private calls = 0

  async createInstance(): Promise<ProvisionedInstance> {
    this.calls += 1
    if (this.calls === 1)
      throw new ProviderError(ProviderErrorCode.UNAVAILABLE, '模拟一次 503')
    return { instanceId: 'i-00000000000000aa', privateIp: '10.0.0.8', existing: false }
  }
}

/** 调用进入后挂起，放行后以配置类错误（HTTP 401）失败：用来在调用期间改动工单 */
class GatedConfigFailureProvider extends CloudProvider {
  readonly entered = deferred<ProvisionRequest>()
  private readonly gate = deferred<void>()

  async createInstance(request: ProvisionRequest): Promise<ProvisionedInstance> {
    this.entered.resolve(request)
    await this.gate.promise
    throw new ProviderError(ProviderErrorCode.CONFIG, '开通接口返回配置类错误（HTTP 401）', 401)
  }

  release(): void {
    this.gate.resolve()
  }
}

/** 断言执行服务以 ProvisionAttemptError 失败，返回该错误 */
async function failureOf(run: Promise<unknown>): Promise<ProvisionAttemptError> {
  const error = await run.then(() => null, caught => caught)
  expect(error).toBeInstanceOf(ProvisionAttemptError)
  return error as ProvisionAttemptError
}

describe('开通执行服务（U9）', () => {
  let mockApp: NestFastifyApplication
  let moduleRef: TestingModule
  let conn: mysql.Connection
  let cfg: ResTicketConfig
  let executor: ProvisionExecutorService
  let em: EntityManager
  let events: TicketEventService

  async function executionRow(id: number): Promise<mysql.RowDataPacket> {
    const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT * FROM res_ticket_execution WHERE id = ?', [id])
    return rows[0]
  }

  async function ticketRow(id: number): Promise<mysql.RowDataPacket> {
    const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT * FROM res_ticket WHERE id = ?', [id])
    return rows[0]
  }

  async function attempts(executionId: number): Promise<mysql.RowDataPacket[]> {
    const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT * FROM res_ticket_attempt WHERE execution_id = ? ORDER BY attempt_no', [executionId])
    return rows
  }

  async function eventTypes(ticketId: number): Promise<string[]> {
    const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT event_type FROM res_ticket_event WHERE ticket_id = ? ORDER BY id', [ticketId])
    return rows.map(row => row.event_type)
  }

  async function instanceRows(ticketId: number): Promise<mysql.RowDataPacket[]> {
    const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT * FROM mock_cloud_instance WHERE idempotency_key = ?', [`ticket-${ticketId}`])
    return rows
  }

  const outcomes = (ticketId: number) => mockOutcomes(conn, `ticket-${ticketId}`)

  /** next_retry_at 距数据库当前时间还有多少毫秒 */
  async function retryRemainingInDb(executionId: number): Promise<number> {
    const [rows] = await conn.query<mysql.RowDataPacket[]>(
      'SELECT TIMESTAMPDIFF(MICROSECOND, NOW(3), next_retry_at) / 1000 AS ms FROM res_ticket_execution WHERE id = ?',
      [executionId],
    )
    return Number(rows[0].ms)
  }

  /**
   * 断言 next_retry_at 等于“数据库当前时间 + 退避延迟”：刚写入后，它距数据库 NOW(3) 的剩余时间略小于延迟，容差覆盖用例自身耗时。
   * 不拿 updated_at 作基准：TypeORM 以不带精度的 CURRENT_TIMESTAMP 更新该列，小数秒被截断。
   */
  async function expectRetryScheduledByDbClock(executionId: number, delayMs: number): Promise<void> {
    const remaining = await retryRemainingInDb(executionId)
    expect(remaining).toBeGreaterThan(delayMs - 1000)
    expect(remaining).toBeLessThanOrEqual(delayMs)
  }

  async function eventDetails(ticketId: number, eventType: TicketEventType): Promise<Record<string, unknown>[]> {
    const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT detail FROM res_ticket_event WHERE ticket_id = ? AND event_type = ? ORDER BY id', [ticketId, eventType])
    return rows.map(row => row.detail)
  }

  async function retryScheduledDetails(ticketId: number): Promise<{ nextRetryAt: string, delayMs: number }[]> {
    const [rows] = await conn.query<mysql.RowDataPacket[]>(
      'SELECT detail FROM res_ticket_event WHERE ticket_id = ? AND event_type = ? ORDER BY id',
      [ticketId, TicketEventType.RETRY_SCHEDULED],
    )
    return rows.map(row => row.detail)
  }

  /** 等待被 holder 连接阻塞、正在等待指定表行锁的语句，返回它的 SQL 文本（取自 performance_schema） */
  async function blockedStatementOn(holder: mysql.Connection, table: string): Promise<string> {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const [rows] = await holder.query<mysql.RowDataPacket[]>(
        'SELECT s.SQL_TEXT AS sqlText FROM performance_schema.data_lock_waits w '
        + 'JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID '
        + 'JOIN performance_schema.events_statements_current s ON s.THREAD_ID = w.REQUESTING_THREAD_ID '
        + 'WHERE w.BLOCKING_THREAD_ID = (SELECT THREAD_ID FROM performance_schema.threads WHERE PROCESSLIST_ID = CONNECTION_ID()) '
        + 'AND l.OBJECT_NAME = ?',
        [table],
      )
      if (rows.length > 0)
        return String(rows[0].sqlText)
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw new Error(`5 秒内没有观察到等待 ${table} 行锁的语句`)
  }

  /** 与模块内执行服务共享数据库与事件服务、但使用不同 provider 或 worker 标识的执行服务 */
  function executorWith(provider: CloudProvider, workerId: string): ProvisionExecutorService {
    return new ProvisionExecutorService(em, events, provider, cfg, workerId)
  }

  beforeAll(async () => {
    conn = await openTestConnection()
    mockApp = await startMockCloud()
    const defaults = testConfig()
    const mockCloud = { ...defaults.mockCloud, enabled: true, token: MOCK_TOKEN, baseUrl: await mockApp.getUrl() }
    moduleRef = await createTicketTestingModule(
      [
        TicketEventService,
        { provide: CloudProvider, useClass: CloudProviderClient },
        { provide: WORKER_ID, useValue: WORKER },
        ProvisionExecutorService,
      ],
      { config: { mockCloud } },
    )
    cfg = moduleRef.get(RES_TICKET_CONFIG)
    executor = moduleRef.get(ProvisionExecutorService)
    em = moduleRef.get(EntityManager)
    events = moduleRef.get(TicketEventService)
  })

  beforeEach(async () => {
    await resetTicketTables(conn)
    await setMockMode(conn, 'success')
  })

  afterAll(async () => {
    await setMockMode(conn, 'success')
    await resetTicketTables(conn)
    await moduleRef.close()
    await mockApp.close()
    await conn.end()
  })

  it('成功路径：1 次成功尝试，轮次成功并释放租约，工单已开通并写入实例 ID 与 IP，事件完整', async () => {
    const { ticketId, executionId } = await insertProvisioningTicket(conn)
    const before = await ticketRow(ticketId)

    expect(await executor.execute({ executionId, ...JOB })).toBe(ExecuteOutcome.SUCCEEDED)

    const [attempt] = await attempts(executionId)
    expect(attempt).toMatchObject({ attempt_no: 1, status: AttemptStatus.SUCCEEDED, worker_id: WORKER, job_attempts_made: 0 })
    expect(attempt.provider_instance_id).toMatch(/^i-[0-9a-f]{16}$/)
    expect(await executionRow(executionId)).toMatchObject({ status: ExecutionStatus.SUCCEEDED, lease_owner: null, lease_until: null, failed_attempts: 0 })
    const ticket = await ticketRow(ticketId)
    expect(ticket).toMatchObject({ status: TicketStatus.PROVISIONED, instance_id: attempt.provider_instance_id, version: before.version + 1, last_error_code: null })
    expect(ticket.instance_ip).toMatch(/^10\./)
    expect(ticket.finished_at).not.toBeNull()
    expect(await eventTypes(ticketId)).toEqual([TicketEventType.ATTEMPT_STARTED, TicketEventType.ATTEMPT_SUCCEEDED, TicketEventType.PROVISIONED])
    expect(await outcomes(ticketId)).toEqual(['CREATED'])
  })

  it('covers AE6：mock 为 fail 时同一 job 连续运行 3 次，前两次后轮次 RETRY_WAIT 且有 next_retry_at，第 3 次后轮次与工单失败', async () => {
    await setMockMode(conn, 'fail')
    const { ticketId, executionId } = await insertProvisioningTicket(conn)

    const first = await failureOf(executor.execute({ executionId, attemptsMade: 0, attempts: 3 }))
    expect(first).toMatchObject({ code: ProviderErrorCode.UNAVAILABLE, final: false })
    let execution = await executionRow(executionId)
    expect(execution).toMatchObject({ status: ExecutionStatus.RETRY_WAIT, failed_attempts: 1, lease_owner: null, last_error_code: ProviderErrorCode.UNAVAILABLE })
    // 指数退避：round((2^1 − 1) × 3000) = 3000ms；重试时间按数据库时间写入（计划 002 KTD2）
    await expectRetryScheduledByDbClock(executionId, 3000)
    expect((await ticketRow(ticketId)).status).toBe(TicketStatus.PROVISIONING)

    const second = await failureOf(executor.execute({ executionId, attemptsMade: 1, attempts: 3 }))
    expect(second.final).toBe(false)
    execution = await executionRow(executionId)
    expect(execution).toMatchObject({ status: ExecutionStatus.RETRY_WAIT, failed_attempts: 2 })
    // round((2^2 − 1) × 3000) = 9000ms
    await expectRetryScheduledByDbClock(executionId, 9000)

    const third = await failureOf(executor.execute({ executionId, attemptsMade: 2, attempts: 3 }))
    expect(third.final).toBe(true)
    expect(await executionRow(executionId)).toMatchObject({ status: ExecutionStatus.FAILED, failed_attempts: 3, next_retry_at: null, lease_owner: null })
    const ticket = await ticketRow(ticketId)
    expect(ticket).toMatchObject({ status: TicketStatus.PROVISION_FAILED, last_error_code: ProviderErrorCode.UNAVAILABLE })
    expect(ticket.last_error_message).toContain('503')
    // 计划 003 KTD4（covers AE2）：可重试的失败仍计入轮次上限，不返还额度
    expect(ticket.round_credit).toBe(0)
    expect(await eventDetails(ticketId, TicketEventType.EXECUTION_FAILED)).toEqual([
      expect.objectContaining({ failedAttempts: 3, errorCode: ProviderErrorCode.UNAVAILABLE, countsTowardLimit: true, httpStatus: 503 }),
    ])

    const rows = await attempts(executionId)
    expect(rows.map(row => [row.attempt_no, row.status, row.error_code])).toEqual([
      [1, AttemptStatus.FAILED, ProviderErrorCode.UNAVAILABLE],
      [2, AttemptStatus.FAILED, ProviderErrorCode.UNAVAILABLE],
      [3, AttemptStatus.FAILED, ProviderErrorCode.UNAVAILABLE],
    ])
    expect(await eventTypes(ticketId)).toEqual([
      TicketEventType.ATTEMPT_STARTED,
      TicketEventType.ATTEMPT_FAILED,
      TicketEventType.RETRY_SCHEDULED,
      TicketEventType.ATTEMPT_STARTED,
      TicketEventType.ATTEMPT_FAILED,
      TicketEventType.RETRY_SCHEDULED,
      TicketEventType.ATTEMPT_STARTED,
      TicketEventType.ATTEMPT_FAILED,
      TicketEventType.EXECUTION_FAILED,
    ])
    expect(await outcomes(ticketId)).toEqual(['FAILED', 'FAILED', 'FAILED'])
  })

  it('covers 计划 002 AE2：应用时钟比数据库快 10 分钟时，next_retry_at 仍按数据库时间写入；重试事件的时间与列值一致、delayMs 取退避计算值', async () => {
    await setMockMode(conn, 'fail')
    const { ticketId, executionId } = await insertProvisioningTicket(conn)
    // 隔离环境里应用与数据库同机、时钟几乎一致，不人为制造偏移就区分不出写入用的是哪个时钟。只伪造 Date，定时器保持真实
    jest.useFakeTimers({
      doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
    })
    jest.setSystemTime(Date.now() + 10 * 60_000)
    let firstRetryAt: Date
    try {
      await failureOf(executor.execute({ executionId, attemptsMade: 0, attempts: 3 }))
      await expectRetryScheduledByDbClock(executionId, 3000)
      firstRetryAt = (await executionRow(executionId)).next_retry_at

      await failureOf(executor.execute({ executionId, attemptsMade: 1, attempts: 3 }))
      await expectRetryScheduledByDbClock(executionId, 9000)
    }
    finally {
      jest.useRealTimers()
    }

    const secondRetryAt: Date = (await executionRow(executionId)).next_retry_at
    expect(await retryScheduledDetails(ticketId)).toEqual([
      { nextAttemptNo: 2, nextRetryAt: firstRetryAt.toISOString(), delayMs: 3000 },
      { nextAttemptNo: 3, nextRetryAt: secondRetryAt.toISOString(), delayMs: 9000 },
    ])
  })

  it('失败尝试写结果时释放租约：失败后立即再次处理同一轮次能马上抢占成功', async () => {
    await setMockMode(conn, 'fail')
    const { ticketId, executionId } = await insertProvisioningTicket(conn)
    await failureOf(executor.execute({ executionId, attemptsMade: 0, attempts: 3 }))

    await setMockMode(conn, 'success')
    expect(await executor.execute({ executionId, attemptsMade: 1, attempts: 3 })).toBe(ExecuteOutcome.SUCCEEDED)
    expect((await attempts(executionId)).map(row => row.status)).toEqual([AttemptStatus.FAILED, AttemptStatus.SUCCEEDED])
    expect(await ticketRow(ticketId)).toMatchObject({ status: TicketStatus.PROVISIONED, last_error_code: null })
  })

  it('covers AE5：轮次已成功时再次处理（同 jobId 与不同 jobId 各一次）不新增尝试、不调用 mock、工单不变', async () => {
    const { ticketId, executionId } = await insertProvisioningTicket(conn)
    await executor.execute({ executionId, ...JOB })
    const ticketBefore = await ticketRow(ticketId)

    // 同一 job 的重复消息与另一个指向同一轮次的 job：执行服务只以 executionId 定位
    expect(await executor.execute({ executionId, attemptsMade: 0, attempts: 3 })).toBe(ExecuteOutcome.SKIPPED)
    expect(await executorWith(moduleRef.get(CloudProvider), 'other-host:7:bbbbbb').execute({ executionId, attemptsMade: 0, attempts: 1 })).toBe(ExecuteOutcome.SKIPPED)

    expect(await attempts(executionId)).toHaveLength(1)
    expect(await outcomes(ticketId)).toEqual(['CREATED'])
    expect(await ticketRow(ticketId)).toEqual(ticketBefore)
  })

  it('并发处理同一轮次：两个执行服务只有一个抢到租约并调用 mock，另一个跳过', async () => {
    const { ticketId, executionId } = await insertProvisioningTicket(conn)
    const other = executorWith(moduleRef.get(CloudProvider), 'other-host:7:bbbbbb')

    const results = await Promise.all([
      executor.execute({ executionId, ...JOB }),
      other.execute({ executionId, ...JOB }),
    ])

    expect([...results].sort()).toEqual([ExecuteOutcome.SKIPPED, ExecuteOutcome.SUCCEEDED])
    expect(await attempts(executionId)).toHaveLength(1)
    expect(await outcomes(ticketId)).toEqual(['CREATED'])
    expect((await ticketRow(ticketId)).status).toBe(TicketStatus.PROVISIONED)
  })

  it('遗留 RUNNING 尝试且租约未过期时跳过；租约过期后新尝试把它标记为 INTERRUPTED 并以 attempt_no + 1 开始', async () => {
    const ticketId = await insertTicket(conn, { applicant: USERS.aEmp1, status: TicketStatus.PROVISIONING, currentRound: 1 })
    const executionId = await insertExecution(conn, { ticketId, status: ExecutionStatus.RUNNING, leaseOwner: 'dead-host:9:cccccc:0123456789ab', leaseOffsetMs: 5000 })
    const leftoverId = await insertAttempt(conn, { executionId, ticketId, attemptNo: 1, status: AttemptStatus.RUNNING, workerId: 'dead-host:9:cccccc' })

    expect(await executor.execute({ executionId, ...JOB })).toBe(ExecuteOutcome.SKIPPED)
    expect(await outcomes(ticketId)).toEqual([])

    await conn.query('UPDATE res_ticket_execution SET lease_until = DATE_SUB(NOW(3), INTERVAL 1 SECOND) WHERE id = ?', [executionId])
    expect(await executor.execute({ executionId, ...JOB })).toBe(ExecuteOutcome.SUCCEEDED)

    const rows = await attempts(executionId)
    expect(rows.map(row => [row.id === leftoverId, row.attempt_no, row.status])).toEqual([
      [true, 1, AttemptStatus.INTERRUPTED],
      [false, 2, AttemptStatus.SUCCEEDED],
    ])
    expect(rows[0].error_code).toBe(INTERRUPTED_ERROR_CODE)
    expect(await eventTypes(ticketId)).toEqual([
      TicketEventType.ATTEMPT_INTERRUPTED,
      TicketEventType.ATTEMPT_STARTED,
      TicketEventType.ATTEMPT_SUCCEEDED,
      TicketEventType.PROVISIONED,
    ])
  })

  describe('provider 异常分类', () => {
    let stub: Server
    let stubUrl: string

    beforeAll(async () => {
      // 返回 200 但缺少实例字段的“厂商”
      stub = createServer((_request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ ok: true }))
      })
      await new Promise<void>(resolve => stub.listen(0, '127.0.0.1', resolve))
      stubUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
    })

    afterAll(async () => {
      await new Promise(resolve => stub.close(resolve))
    })

    function clientWith(overrides: Partial<ResTicketConfig['mockCloud']>): CloudProviderClient {
      return new CloudProviderClient({ ...cfg, mockCloud: { ...cfg.mockCloud, ...overrides } })
    }

    it('计划 003 KTD4：mock 返回 401（令牌错误）归为配置类错误，本轮第 1 次尝试即最终失败并返还 1 轮额度', async () => {
      const { ticketId, executionId } = await insertProvisioningTicket(conn)
      const error = await failureOf(executorWith(clientWith({ token: 'x'.repeat(40) }), WORKER).execute({ executionId, ...JOB }))

      expect(error).toMatchObject({ code: ProviderErrorCode.CONFIG, final: true, retryable: false, httpStatus: 401, ticketId })
      const [attempt] = await attempts(executionId)
      expect(attempt).toMatchObject({ status: AttemptStatus.FAILED, error_code: ProviderErrorCode.CONFIG, provider_instance_id: null })
      expect(attempt.error_message).toContain('401')
      expect(await ticketRow(ticketId)).toMatchObject({ status: TicketStatus.PROVISION_FAILED, last_error_code: ProviderErrorCode.CONFIG, round_credit: 1 })
    })

    it.each([
      ['200 响应缺少实例字段', 'stub', ProviderErrorCode.REJECTED, '缺少实例字段'],
      ['连接被拒绝', { baseUrl: 'http://127.0.0.1:1' }, ProviderErrorCode.UNAVAILABLE, '连接失败'],
    ])('%s 时尝试记为对应错误码的失败，不会被当成成功', async (_label, overrides, code, messagePart) => {
      const { ticketId, executionId } = await insertProvisioningTicket(conn)
      const client = clientWith(overrides === 'stub' ? { baseUrl: stubUrl } : overrides as Partial<ResTicketConfig['mockCloud']>)

      const error = await failureOf(executorWith(client, WORKER).execute({ executionId, ...JOB }))

      expect(error.code).toBe(code)
      const [attempt] = await attempts(executionId)
      expect(attempt).toMatchObject({ status: AttemptStatus.FAILED, error_code: code, provider_instance_id: null })
      expect(attempt.error_message).toContain(messagePart)
      expect(await ticketRow(ticketId)).toMatchObject({ status: TicketStatus.PROVISIONING, instance_id: null, last_error_code: code })
    })
  })

  it('租约被接管后原执行者的结果写入影响 0 行而被放弃，新持有者的租约与轮次状态不受影响', async () => {
    const { ticketId, executionId } = await insertProvisioningTicket(conn)
    const providerA = new GatedProvider()
    const providerB = new GatedProvider()
    const runA = executorWith(providerA, 'worker-a:1:aaaaaa').execute({ executionId, ...JOB })
    await providerA.entered.promise
    const leaseA = (await executionRow(executionId)).lease_owner as string
    expect(leaseA.startsWith('worker-a:1:aaaaaa:')).toBe(true)

    // 模拟 A 停顿超过租约，B 接管
    await conn.query('UPDATE res_ticket_execution SET lease_until = DATE_SUB(NOW(3), INTERVAL 1 SECOND) WHERE id = ?', [executionId])
    const runB = executorWith(providerB, 'worker-b:2:bbbbbb').execute({ executionId, ...JOB })
    await providerB.entered.promise
    const leaseB = (await executionRow(executionId)).lease_owner as string
    expect(leaseB.startsWith('worker-b:2:bbbbbb:')).toBe(true)
    expect(leaseB).not.toBe(leaseA)

    providerA.release({ instanceId: 'i-aaaaaaaaaaaaaaaa', privateIp: '10.0.0.1', existing: false })
    expect(await runA).toBe(ExecuteOutcome.ABANDONED)
    expect(await executionRow(executionId)).toMatchObject({ status: ExecutionStatus.RUNNING, lease_owner: leaseB })
    expect((await attempts(executionId)).map(row => [row.attempt_no, row.status, row.worker_id])).toEqual([
      [1, AttemptStatus.INTERRUPTED, 'worker-a:1:aaaaaa'],
      [2, AttemptStatus.RUNNING, 'worker-b:2:bbbbbb'],
    ])
    expect(await ticketRow(ticketId)).toMatchObject({ status: TicketStatus.PROVISIONING, instance_id: null, finished_at: null, expires_at: null })

    providerB.release({ instanceId: 'i-bbbbbbbbbbbbbbbb', privateIp: '10.0.0.2', existing: true })
    expect(await runB).toBe(ExecuteOutcome.SUCCEEDED)
    expect(await executionRow(executionId)).toMatchObject({ status: ExecutionStatus.SUCCEEDED, lease_owner: null })
    expect(await ticketRow(ticketId)).toMatchObject({ status: TicketStatus.PROVISIONED, instance_id: 'i-bbbbbbbbbbbbbbbb' })
  })

  it('结果写入以本次租约令牌为条件：令牌被替换时即使尝试仍为执行中也放弃写入', async () => {
    const { ticketId, executionId } = await insertProvisioningTicket(conn)
    const provider = new GatedProvider()
    const run = executorWith(provider, 'worker-a:1:aaaaaa').execute({ executionId, ...JOB })
    await provider.entered.promise
    // 只替换租约令牌、不动尝试记录，单独验证 lease_owner 条件
    await conn.query('UPDATE res_ticket_execution SET lease_owner = ? WHERE id = ?', ['worker-z:9:zzzzzz:000000000000', executionId])

    provider.release({ instanceId: 'i-aaaaaaaaaaaaaaaa', privateIp: '10.0.0.1', existing: false })
    expect(await run).toBe(ExecuteOutcome.ABANDONED)
    expect(await executionRow(executionId)).toMatchObject({ status: ExecutionStatus.RUNNING, lease_owner: 'worker-z:9:zzzzzz:000000000000' })
    expect((await attempts(executionId))[0].status).toBe(AttemptStatus.RUNNING)
    expect(await ticketRow(ticketId)).toMatchObject({ status: TicketStatus.PROVISIONING, instance_id: null, expires_at: null })
  })

  it('工单已不在开通中时跳过并且不调用 mock', async () => {
    const { ticketId, executionId } = await insertProvisioningTicket(conn)
    await conn.query('UPDATE res_ticket SET status = ? WHERE id = ?', [TicketStatus.PROVISION_FAILED, ticketId])

    expect(await executor.execute({ executionId, ...JOB })).toBe(ExecuteOutcome.SKIPPED)
    expect(await attempts(executionId)).toHaveLength(0)
    expect(await outcomes(ticketId)).toEqual([])
    expect((await executionRow(executionId)).status).toBe(ExecutionStatus.QUEUED)
  })

  it('covers AE10：timeout 模式下第 1 次尝试记为 PROVIDER_TIMEOUT 失败，第 2 次尝试拿到同一实例而成功，实例数为 1', async () => {
    await setMockMode(conn, 'timeout')
    const { ticketId, executionId } = await insertProvisioningTicket(conn)
    const startedAt = Date.now()

    const first = await failureOf(executor.execute({ executionId, attemptsMade: 0, attempts: 3 }))
    expect(first.code).toBe(ProviderErrorCode.TIMEOUT)
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(cfg.providerTimeoutMs - 50)

    // 服务端在 6.5 秒时完成创建
    let created: mysql.RowDataPacket[] = []
    while (created.length === 0 && Date.now() - startedAt < 9000) {
      await new Promise(resolve => setTimeout(resolve, 200))
      created = await instanceRows(ticketId)
    }
    expect(created).toHaveLength(1)

    expect(await executor.execute({ executionId, attemptsMade: 1, attempts: 3 })).toBe(ExecuteOutcome.SUCCEEDED)
    const rows = await attempts(executionId)
    expect(rows.map(row => [row.attempt_no, row.status, row.error_code])).toEqual([
      [1, AttemptStatus.FAILED, ProviderErrorCode.TIMEOUT],
      [2, AttemptStatus.SUCCEEDED, null],
    ])
    expect(rows[1].provider_instance_id).toBe(created[0].instance_id)
    expect(await instanceRows(ticketId)).toHaveLength(1)
    expect(await outcomes(ticketId)).toEqual(['TIMEOUT_CREATED', 'EXISTING'])
    expect(await ticketRow(ticketId)).toMatchObject({ status: TicketStatus.PROVISIONED, instance_id: created[0].instance_id })
  }, 30_000)

  it('计划 003 KTD9：结果事务先锁工单行再写尝试与事件，工单行被占用时它等在 SELECT ... FOR UPDATE 上且没有新事件', async () => {
    const { ticketId, executionId } = await insertProvisioningTicket(conn)
    const gated = new GatedProvider()
    const run = executorWith(gated, WORKER).execute({ executionId, ...JOB })
    // 领取已提交、开通调用进行中
    await gated.entered.promise
    const eventsAfterClaim = await eventTypes(ticketId)
    expect(eventsAfterClaim).toEqual([TicketEventType.ATTEMPT_STARTED])

    const holder = await openTestConnection()
    try {
      await holder.query('START TRANSACTION')
      await holder.query('SELECT id FROM res_ticket WHERE id = ? FOR UPDATE', [ticketId])
      gated.release({ instanceId: 'i-00000000000000bb', privateIp: '10.0.0.9', existing: false })

      // 旧顺序下等待发生在插入事件时的外键检查（INSERT INTO res_ticket_event），这里应等在显式的工单行锁上
      expect(await blockedStatementOn(holder, 'res_ticket')).toMatch(/FROM `res_ticket`.*FOR UPDATE/)
      expect(await eventTypes(ticketId)).toEqual(eventsAfterClaim)
      await holder.query('COMMIT')
    }
    finally {
      await holder.query('ROLLBACK').catch(() => undefined)
      await holder.end()
    }

    expect(await run).toBe(ExecuteOutcome.SUCCEEDED)
    expect(await eventTypes(ticketId)).toEqual([TicketEventType.ATTEMPT_STARTED, TicketEventType.ATTEMPT_SUCCEEDED, TicketEventType.PROVISIONED])
  })

  describe('到期时间（计划 003 U8）', () => {
    /** 到期时间减完成时间（微秒），以及完成时间距数据库当前时间（毫秒） */
    async function expiryOf(ticketId: number): Promise<{ gapUs: number, ageMs: number }> {
      const [rows] = await conn.query<mysql.RowDataPacket[]>(
        'SELECT TIMESTAMPDIFF(MICROSECOND, finished_at, expires_at) AS gap, TIMESTAMPDIFF(MICROSECOND, finished_at, NOW(3)) / 1000 AS age FROM res_ticket WHERE id = ?',
        [ticketId],
      )
      return { gapUs: Number(rows[0].gap), ageMs: Number(rows[0].age) }
    }

    it.each([2, 30])('covers AE5：应用时钟比数据库快 10 分钟时，申请 %i 天的工单开通后，完成与到期时间都按数据库时间写入、差值恰好是申请天数', async (days) => {
      const { ticketId, executionId } = await insertProvisioningTicket(conn)
      await conn.query('UPDATE res_ticket SET duration_days = ? WHERE id = ?', [days, ticketId])
      // 与计划 002 AE2 相同的做法：只伪造 Date，定时器保持真实；若完成时间仍取应用时钟，差值会少 10 分钟、完成时间会落在数据库时间之后
      jest.useFakeTimers({
        doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
      })
      jest.setSystemTime(Date.now() + 10 * 60_000)
      try {
        expect(await executor.execute({ executionId, ...JOB })).toBe(ExecuteOutcome.SUCCEEDED)
      }
      finally {
        jest.useRealTimers()
      }
      const { gapUs, ageMs } = await expiryOf(ticketId)
      expect(gapUs).toBe(days * 86_400_000_000)
      expect(ageMs).toBeGreaterThanOrEqual(0)
      expect(ageMs).toBeLessThan(60_000)
    })

    it('fail 模式下自动重试的中途与本轮最终失败都不写完成与到期时间', async () => {
      await setMockMode(conn, 'fail')
      const { ticketId, executionId } = await insertProvisioningTicket(conn)
      await failureOf(executor.execute({ executionId, attemptsMade: 0, attempts: 3 }))
      expect(await ticketRow(ticketId)).toMatchObject({ status: TicketStatus.PROVISIONING, expires_at: null })
      await failureOf(executor.execute({ executionId, attemptsMade: 1, attempts: 3 }))
      await failureOf(executor.execute({ executionId, attemptsMade: 2, attempts: 3 }))
      expect(await ticketRow(ticketId)).toMatchObject({ status: TicketStatus.PROVISION_FAILED, expires_at: null })
    })
  })

  describe('配置类错误立即失败且不计轮次（计划 003 U6）', () => {
    it.each([
      ['unauthorized', 401],
      ['unprocessable', 422],
    ] as const)('covers AE1：模拟云 %s 模式（HTTP %i）只产生 1 次尝试；轮次与工单失败，round_credit 加 1，失败事件注明不计入上限', async (mode, httpStatus) => {
      await setMockMode(conn, mode)
      const { ticketId, executionId } = await insertProvisioningTicket(conn)
      const before = await ticketRow(ticketId)

      const error = await failureOf(executor.execute({ executionId, attemptsMade: 0, attempts: 3 }))

      expect(error).toMatchObject({ code: ProviderErrorCode.CONFIG, final: true, retryable: false, httpStatus, ticketId })
      expect((await attempts(executionId)).map(row => [row.attempt_no, row.status, row.error_code])).toEqual([[1, AttemptStatus.FAILED, ProviderErrorCode.CONFIG]])
      expect(await executionRow(executionId)).toMatchObject({ status: ExecutionStatus.FAILED, failed_attempts: 1, next_retry_at: null, lease_owner: null })
      expect(await ticketRow(ticketId)).toMatchObject({
        status: TicketStatus.PROVISION_FAILED,
        last_error_code: ProviderErrorCode.CONFIG,
        current_round: before.current_round,
        round_credit: before.round_credit + 1,
        version: before.version + 1,
      })
      // 没有 RETRY_SCHEDULED：配置类错误不进入退避重试
      expect(await eventTypes(ticketId)).toEqual([TicketEventType.ATTEMPT_STARTED, TicketEventType.ATTEMPT_FAILED, TicketEventType.EXECUTION_FAILED])
      expect(await eventDetails(ticketId, TicketEventType.EXECUTION_FAILED)).toEqual([
        expect.objectContaining({ failedAttempts: 1, maxAttempts: 3, errorCode: ProviderErrorCode.CONFIG, countsTowardLimit: false, httpStatus }),
      ])
      expect(await outcomes(ticketId)).toEqual(['FAILED'])
    })

    it('同一轮先 503 后 401：第二次尝试即最终失败，failedAttempts=2，同样返还 1 轮额度', async () => {
      await setMockMode(conn, 'fail')
      const { ticketId, executionId } = await insertProvisioningTicket(conn)
      const first = await failureOf(executor.execute({ executionId, attemptsMade: 0, attempts: 3 }))
      expect(first).toMatchObject({ code: ProviderErrorCode.UNAVAILABLE, final: false, retryable: true, httpStatus: 503 })

      await setMockMode(conn, 'unauthorized')
      const second = await failureOf(executor.execute({ executionId, attemptsMade: 1, attempts: 3 }))
      expect(second).toMatchObject({ code: ProviderErrorCode.CONFIG, final: true, retryable: false, httpStatus: 401 })

      expect(await executionRow(executionId)).toMatchObject({ status: ExecutionStatus.FAILED, failed_attempts: 2, next_retry_at: null })
      expect(await ticketRow(ticketId)).toMatchObject({ status: TicketStatus.PROVISION_FAILED, last_error_code: ProviderErrorCode.CONFIG, round_credit: 1 })
      expect(await eventDetails(ticketId, TicketEventType.EXECUTION_FAILED)).toEqual([
        expect.objectContaining({ failedAttempts: 2, countsTowardLimit: false, httpStatus: 401 }),
      ])
      expect(await outcomes(ticketId)).toEqual(['FAILED', 'FAILED'])
    })

    it('调用期间工单已不在本轮开通中：配置类错误只结束轮次，工单不变，也不返还额度', async () => {
      const { ticketId, executionId } = await insertProvisioningTicket(conn)
      const gated = new GatedConfigFailureProvider()
      const run = executorWith(gated, WORKER).execute({ executionId, ...JOB })
      await gated.entered.promise
      // 构造工单行已不指向本轮的状态：执行服务的工单更新以 current_execution_id 为条件，应影响 0 行
      await conn.query('UPDATE res_ticket SET current_execution_id = NULL WHERE id = ?', [ticketId])
      gated.release()

      const error = await failureOf(run)
      expect(error).toMatchObject({ code: ProviderErrorCode.CONFIG, final: true })
      expect(await executionRow(executionId)).toMatchObject({ status: ExecutionStatus.FAILED, failed_attempts: 1 })
      expect(await ticketRow(ticketId)).toMatchObject({ status: TicketStatus.PROVISIONING, round_credit: 0 })
      expect(await eventDetails(ticketId, TicketEventType.EXECUTION_FAILED)).toEqual([expect.objectContaining({ countsTowardLimit: false })])
    })
  })

  describe('结构化日志（计划 003 U3）', () => {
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

    const structured = (source: string) => lines.filter(line => line.startsWith('event=') && line.endsWith(` src=${source}`))
    const eventName = (line: string) => line.slice('event='.length, line.indexOf(' '))

    it('一轮"失败一次后成功"依次输出六个链路事件，每条都带 ticketId 与 executionId', async () => {
      const { ticketId, executionId } = await insertProvisioningTicket(conn)
      const flaky = executorWith(new FailOnceProvider(), WORKER)

      const failure = await failureOf(flaky.execute({ executionId, attemptsMade: 0, attempts: 3 }))
      expect(failure.final).toBe(false)
      expect(await flaky.execute({ executionId, attemptsMade: 1, attempts: 3 })).toBe(ExecuteOutcome.SUCCEEDED)

      const chain = structured('ProvisionExecutorService')
      expect(chain.map(eventName)).toEqual([
        'attempt.started',
        'attempt.failed',
        'retry.scheduled',
        'attempt.started',
        'attempt.succeeded',
        'round.provisioned',
      ])
      expect(chain[1]).toContain(' errorCode=PROVIDER_UNAVAILABLE ')
      expect(chain[1]).toContain(' final=false ')
      // 首次重试的退避：round((2^1 − 1) × 3000) = 3000ms
      expect(chain[2]).toContain(' delayMs=3000 ')
      for (const line of chain) {
        expect(line).toContain(` ticketId=${ticketId} `)
        expect(line).toContain(` executionId=${executionId} `)
        expect(line).toContain(` workerId=${WORKER} `)
      }
    })

    it('队列事件处理函数分别输出 queue.error、job.failed、job.stalled，只含类别与编号', () => {
      const processor = new ProvisionProcessor(executor)
      const job = (id: number, attemptsMade = 0) =>
        ({ id: `exec-${id}`, data: { executionId: id }, attemptsMade, opts: { attempts: 3 } }) as unknown as Job<ProvisionJobData>

      processor.onError(Object.assign(new Error('connect ECONNREFUSED 10.0.0.1:6379'), { code: 'ECONNREFUSED' }))
      processor.onFailed(job(7, 3), new ProvisionAttemptError(ProviderErrorCode.UNAVAILABLE, '开通接口返回 503', true))
      processor.onFailed(job(8, 1), new TypeError('意外错误'))
      processor.onStalled(job(9))

      expect(structured('ProvisionProcessor')).toEqual([
        'event=queue.error errorClass=Error:ECONNREFUSED src=ProvisionProcessor',
        'event=job.failed executionId=7 errorCode=PROVIDER_UNAVAILABLE attemptsMade=3 final=true jobId=exec-7 src=ProvisionProcessor',
        'event=job.failed executionId=8 attemptsMade=1 errorClass=TypeError final=false jobId=exec-8 src=ProvisionProcessor',
        'event=job.stalled executionId=9 jobId=exec-9 src=ProvisionProcessor',
      ])
      // 错误原文可能含连接串或云厂商响应，不进入日志
      const all = lines.join('\n')
      expect(all).not.toContain('10.0.0.1')
      expect(all).not.toContain('开通接口返回 503')
    })

    it('真实 bull 失败链路：处理器经 @OnQueueFailed 记录不再重试的 job', async () => {
      const queueConfig = testConfig({ queuePrefix: `${TEST_QUEUE_PREFIX}-u3` })
      const failingExecutor = {
        execute: async () => {
          throw new ProvisionAttemptError(ProviderErrorCode.UNAVAILABLE, '模拟失败', true)
        },
      }
      const ref = await Test.createTestingModule({
        imports: [BullModule.registerQueue({ name: PROVISION_QUEUE, ...provisionQueueOptions(testRedisOptions(), queueConfig) })],
        providers: [ProvisionProcessor, { provide: ProvisionExecutorService, useValue: failingExecutor }],
      }).compile()
      // init 触发 @nestjs/bull 的处理器扫描，把 @Process 与 @OnQueueFailed 绑定到队列
      await ref.init()
      const queue = ref.get<Queue<ProvisionJobData>>(getQueueToken(PROVISION_QUEUE))
      try {
        await queue.obliterate({ force: true })
        const failed = new Promise<void>(resolve => queue.once('failed', () => resolve()))
        await queue.add(PROVISION_JOB, { executionId: 9001 }, { jobId: 'exec-9001', attempts: 1 })
        await failed

        expect(structured('ProvisionProcessor').filter(line => line.startsWith('event=job.failed '))).toEqual([
          'event=job.failed executionId=9001 errorCode=PROVIDER_UNAVAILABLE attemptsMade=1 final=true jobId=exec-9001 src=ProvisionProcessor',
        ])
      }
      finally {
        await queue.obliterate({ force: true })
        await ref.close()
      }
    })

    it('计划 003 KTD4（covers AE1）：真实 bull 下配置类错误的 job 被丢弃——只处理 1 次即进入 failed、不再退避重试，留下一条带 ticketId 的 job.discarded', async () => {
      await setMockMode(conn, 'unauthorized')
      const { ticketId, executionId } = await insertProvisioningTicket(conn)
      const queueConfig = testConfig({ queuePrefix: `${TEST_QUEUE_PREFIX}-u6` })
      const ref = await Test.createTestingModule({
        imports: [BullModule.registerQueue({ name: PROVISION_QUEUE, ...provisionQueueOptions(testRedisOptions(), queueConfig) })],
        providers: [ProvisionProcessor, { provide: ProvisionExecutorService, useValue: executor }],
      }).compile()
      await ref.init()
      const queue = ref.get<Queue<ProvisionJobData>>(getQueueToken(PROVISION_QUEUE))
      const jobId = provisionJobId(executionId)
      /** 等 job 离开 active：被丢弃时为 failed；若仍会重试则为 delayed */
      const settledState = async () => {
        const deadline = Date.now() + 5000
        let state = await (await queue.getJob(jobId)).getState()
        while (state === 'active' && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 50))
          state = await (await queue.getJob(jobId)).getState()
        }
        return state
      }
      try {
        await queue.obliterate({ force: true })
        const failed = new Promise<void>(resolve => queue.once('failed', () => resolve()))
        // 退避只有 200ms：job 若没被丢弃，bull 很快就会安排第二次处理
        await queue.add(PROVISION_JOB, { executionId }, { jobId, attempts: 3, backoff: { type: 'fixed', delay: 200 } })
        await failed

        expect(await settledState()).toBe('failed')
        expect((await queue.getJob(jobId)).attemptsMade).toBe(1)
        // 等过退避时长再确认一次：仍只有 1 次尝试、1 次云厂商调用
        await new Promise(resolve => setTimeout(resolve, 600))
        expect(await settledState()).toBe('failed')
        expect(await attempts(executionId)).toHaveLength(1)
        expect(await outcomes(ticketId)).toEqual(['FAILED'])
        expect(await ticketRow(ticketId)).toMatchObject({ status: TicketStatus.PROVISION_FAILED, round_credit: 1 })

        expect(structured('ProvisionProcessor').filter(line => line.startsWith('event=job.discarded '))).toEqual([
          `event=job.discarded ticketId=${ticketId} executionId=${executionId} errorCode=PROVIDER_CONFIG httpStatus=401 src=ProvisionProcessor`,
        ])
      }
      finally {
        await queue.obliterate({ force: true })
        await ref.close()
      }
    })
  })
})
