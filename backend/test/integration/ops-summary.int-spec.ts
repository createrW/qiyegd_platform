/**
 * 计划 003 U11：worker 快照与运维概览（真实 MySQL qiyegd_test 与测试 Redis DB）。
 */
import { tmpdir } from 'node:os'
import path from 'node:path'

import { Logger } from '@nestjs/common'
import { TestingModule } from '@nestjs/testing'
import Redis from 'ioredis'
import mysql from 'mysql2/promise'
import { EntityManager } from 'typeorm'

import { REDIS_CLIENT } from '~/common/decorators/inject-redis.decorator'
import { BusinessException } from '~/common/exceptions/biz.exception'
import { ExecutionStatus, TicketStatus } from '~/modules/resource-ticket/domain/ticket-status'
import { OpsSummaryService } from '~/modules/resource-ticket/ops/ops-summary.service'
import { RedisOpTimeoutError } from '~/modules/resource-ticket/queue/redis-timeout'
import { RES_TICKET_CONFIG, ResTicketConfig } from '~/modules/resource-ticket/resource-ticket.config'
import { TicketActorService } from '~/modules/resource-ticket/services/ticket-actor.service'
import { WorkerStatusService } from '~/modules/resource-ticket/services/worker-status.service'
import { WorkerHeartbeatService } from '~/modules/resource-ticket/worker/worker-heartbeat.service'

import { createTicketTestingModule } from '../support/test-app'
import { openTestConnection, resetTicketTables } from '../support/test-db'
import { testRedisOptions } from '../support/test-redis'
import { insertExecution, insertTicket, USERS } from '../support/ticket-fixtures'

const SENSITIVE_PURPOSE = '敏感用途说明-仅供本测试识别'
const SENSITIVE_ERROR = '错误原文-仅供本测试识别'
const DEPTH = { waiting: 4, active: 2, delayed: 1, failed: 3 }
const SCAN = { finishedAt: '2026-11-28T10:00:00.000Z', scanned: 5, healthy: 5, requeued: 0, failed: 0, deferred: 0, errors: 0, quarantined: 1, aborted: false, durationMs: 9 }

describe('worker 快照与运维概览（计划 003 U11）', () => {
  let moduleRef: TestingModule
  let conn: mysql.Connection
  let redis: Redis
  let actors: TicketActorService
  let summaries: OpsSummaryService
  let cfg: ResTicketConfig
  const ids: Record<string, number> = {}

  const actorOf = (user: { uid: number }) => actors.resolve({ uid: user.uid })

  async function clearWorkerKeys(): Promise<void> {
    const keys = await redis.keys('res:worker:*')
    if (keys.length > 0)
      await redis.del(...keys)
  }

  async function codeOf(promise: Promise<unknown>): Promise<number> {
    try {
      await promise
      return 0
    }
    catch (error) {
      if (error instanceof BusinessException)
        return error.getErrorCode()
      throw error
    }
  }

  /** 把某张工单或轮次的时间列设为“数据库当前时间减去若干秒” */
  async function ago(table: 'res_ticket' | 'res_ticket_execution', column: string, id: number, seconds: number): Promise<void> {
    await conn.query(`UPDATE \`${table}\` SET \`${column}\` = DATE_SUB(NOW(3), INTERVAL ? SECOND) WHERE id = ?`, [seconds, id])
  }

  async function provisioningRound(status: ExecutionStatus, queuedSecondsAgo: number): Promise<{ ticketId: number, executionId: number }> {
    const ticketId = await insertTicket(conn, { applicant: USERS.aEmp1, status: TicketStatus.PROVISIONING, currentRound: 1 })
    const executionId = await insertExecution(conn, { ticketId, status })
    await ago('res_ticket_execution', 'queued_at', executionId, queuedSecondsAgo)
    return { ticketId, executionId }
  }

  beforeAll(async () => {
    conn = await openTestConnection()
    redis = new Redis(testRedisOptions())
    moduleRef = await createTicketTestingModule([
      TicketActorService,
      WorkerStatusService,
      OpsSummaryService,
      { provide: REDIS_CLIENT, useValue: redis },
    ])
    actors = moduleRef.get(TicketActorService)
    summaries = moduleRef.get(OpsSummaryService)
    cfg = moduleRef.get(RES_TICKET_CONFIG)
  })

  beforeEach(async () => {
    await resetTicketTables(conn)
    await clearWorkerKeys()
    ids.pendingOld = await insertTicket(conn, { applicant: USERS.aEmp1, purpose: SENSITIVE_PURPOSE })
    await ago('res_ticket', 'submitted_at', ids.pendingOld, 7200)
    ids.pendingNew = await insertTicket(conn, { applicant: USERS.aEmp2 })
    ids.queued = (await provisioningRound(ExecutionStatus.QUEUED, 600)).executionId
    ids.running = (await provisioningRound(ExecutionStatus.RUNNING, 300)).executionId
    ids.retryWait = (await provisioningRound(ExecutionStatus.RETRY_WAIT, 180)).executionId
    const quarantined = await provisioningRound(ExecutionStatus.RUNNING, 1800)
    ids.quarantined = quarantined.executionId
    ids.quarantinedTicket = quarantined.ticketId
    await conn.query('UPDATE res_ticket_execution SET reconcile_failures = ? WHERE id = ?', [cfg.reconcileFailureLimit, ids.quarantined])

    for (const [key, finishedSecondsAgo] of [['failedRecent', 300], ['failedOld', 3600]] as const) {
      const ticketId = await insertTicket(conn, { applicant: USERS.aEmp1, status: TicketStatus.PROVISION_FAILED, currentRound: 1 })
      const executionId = await insertExecution(conn, { ticketId, status: ExecutionStatus.FAILED, failedAttempts: 3 })
      await ago('res_ticket_execution', 'finished_at', executionId, finishedSecondsAgo)
      await conn.query('UPDATE res_ticket SET last_error_code = ?, last_error_message = ? WHERE id = ?', ['PROVIDER_UNAVAILABLE', SENSITIVE_ERROR, ticketId])
      await conn.query('UPDATE res_ticket_execution SET last_error_message = ? WHERE id = ?', [SENSITIVE_ERROR, executionId])
      ids[key] = executionId
    }

    for (const offsetDays of [2, -1, 10]) {
      const id = await insertTicket(conn, { applicant: USERS.aEmp2, status: TicketStatus.PROVISIONED, currentRound: 1 })
      await conn.query('UPDATE res_ticket SET finished_at = NOW(3), expires_at = DATE_ADD(NOW(3), INTERVAL ? DAY) WHERE id = ?', [offsetDays, id])
    }
    await insertTicket(conn, { applicant: USERS.bEmp1, status: TicketStatus.REJECTED })
    await insertTicket(conn, { applicant: USERS.bEmp1, status: TicketStatus.WITHDRAWN })
  })

  afterAll(async () => {
    await resetTicketTables(conn)
    await clearWorkerKeys()
    await moduleRef.close()
    redis.disconnect()
    await conn.end()
  })

  it('covers AE10：数据库部分的计数与时长正确；响应只含计数、时长与编号，不含申请人、用途说明与错误原文', async () => {
    const summary = await summaries.summary(await actorOf(USERS.auditor))

    expect(summary.tickets).toEqual({
      PENDING_APPROVAL: 2,
      REJECTED: 1,
      WITHDRAWN: 1,
      PROVISIONING: 4,
      PROVISIONED: 3,
      PROVISION_FAILED: 2,
    })
    expect(summary.approval.pending).toBe(2)
    expect(summary.approval.oldestWaitingSeconds).toBeGreaterThanOrEqual(7200)
    expect(summary.approval.oldestWaitingSeconds).toBeLessThan(7260)

    const active = Object.fromEntries(summary.executions.active.map(item => [item.status, item]))
    expect(active.QUEUED).toMatchObject({ count: 1 })
    expect(active.RUNNING).toMatchObject({ count: 2 })
    expect(active.RETRY_WAIT).toMatchObject({ count: 1 })
    // 最久的一轮按入队时间、数据库时钟计算；RUNNING 里最久的是那条被暂停对账的轮次（30 分钟）
    for (const [status, seconds] of [['QUEUED', 600], ['RUNNING', 1800], ['RETRY_WAIT', 180]] as const) {
      expect(active[status].oldestSeconds).toBeGreaterThanOrEqual(seconds)
      expect(active[status].oldestSeconds).toBeLessThan(seconds + 60)
    }
    expect(summary.executions.failedRecently).toEqual({ windowMinutes: 15, count: 1 })
    expect(summary.executions.quarantined).toEqual({
      total: 1,
      items: [{ executionId: ids.quarantined, ticketId: ids.quarantinedTicket, status: ExecutionStatus.RUNNING, reconcileFailures: cfg.reconcileFailureLimit }],
    })
    expect(summary.expiry).toEqual({ warningDays: 3, expiringSoon: 1, expired: 1 })
    expect(Date.parse(summary.generatedAt)).not.toBeNaN()

    const text = JSON.stringify(summary)
    for (const forbidden of [USERS.aEmp1.name, USERS.aEmp2.name, USERS.bEmp1.name, SENSITIVE_PURPOSE, SENSITIVE_ERROR])
      expect(text).not.toContain(forbidden)
  })

  it('权限：审计员与管理员可用；主管与员工的数据范围不是全部，返回 2004', async () => {
    expect((await summaries.summary(await actorOf(USERS.auditor))).tickets.PENDING_APPROVAL).toBe(2)
    expect((await summaries.summary(await actorOf(USERS.admin))).tickets.PENDING_APPROVAL).toBe(2)
    expect(await codeOf(summaries.summary(await actorOf(USERS.aMgr)))).toBe(2004)
    expect(await codeOf(summaries.summary(await actorOf(USERS.aEmp1)))).toBe(2004)
  })

  it('快照：worker 心跳写入后，概览读到在线数、队列深度与最近一次成功对账时间；/meta 的在线状态口径不变', async () => {
    const heartbeat = new WorkerHeartbeatService(
      redis,
      'test-host:7:abc123',
      { ...cfg, heartbeatFile: path.join(tmpdir(), `res-worker-heartbeat-${process.pid}`) },
      { jobCounts: async () => DEPTH } as never,
      { scanStats: () => ({ last: SCAN, lastSuccessful: SCAN }) } as never,
    )
    await heartbeat.beat()

    const summary = await summaries.summary(await actorOf(USERS.admin))
    expect(summary.redisAvailable).toBe(true)
    expect(summary.workers).toMatchObject({ online: 1, queueDepth: DEPTH, lastSuccessfulReconcileAt: SCAN.finishedAt })
    expect(summary.workers!.snapshots).toEqual([expect.objectContaining({ workerId: 'test-host:7:abc123', queue: DEPTH })])
    // 快照键不是心跳键：/meta 仍只按心跳键计数
    expect(await moduleRef.get(WorkerStatusService).status()).toEqual({ online: true, workers: 1, lastSeenAt: expect.any(String) })

    await heartbeat.onApplicationShutdown()
    expect(await redis.exists('res:worker:snapshot:test-host:7:abc123')).toBe(0)
  })

  it('Redis 部分读取失败或超时：数据库部分照常返回，redisAvailable=false、workers=null，并记录错误类别', async () => {
    const lines: string[] = []
    jest.spyOn(Logger.prototype, 'warn').mockImplementation((message: unknown) => {
      lines.push(String(message))
    })
    try {
      const failingWorkers = { overview: async () => {
        throw new RedisOpTimeoutError('worker_overview', 3000)
      } }
      const degraded = new OpsSummaryService(moduleRef.get(EntityManager), failingWorkers as never, cfg)
      const summary = await degraded.summary(await actorOf(USERS.auditor))
      expect(summary.redisAvailable).toBe(false)
      expect(summary.workers).toBeNull()
      expect(summary.tickets.PROVISIONING).toBe(4)
      expect(summary.executions.quarantined.total).toBe(1)
      expect(lines).toContain('event=ops.redis_part_failed errorClass=RedisOpTimeoutError src=OpsSummaryService')
    }
    finally {
      jest.restoreAllMocks()
    }
  })
})
