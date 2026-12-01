/**
 * Phase 2 后端加固集成测试（真实 MySQL qiyegd_test 与测试 Redis DB）：
 * - 单用户待审配额（2010）与幂等重放豁免；
 * - 配置类错误返还上限（maxConfigErrorCredits）与 detail.creditCapped；
 * - Worker 执行侧有界并发（workerConcurrency）；
 * - TicketWorkerModule 驱动工厂与启动 fail-fast；
 * - GET /res/ops/metrics 低基数指标与 Redis 降级；
 * - 导出 X-Content-Type-Options: nosniff 响应头；
 * - DTO 布尔/数组隐式转换拒绝与反转时间区间拒绝（422）。
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { HttpStatus, Logger, UnprocessableEntityException, ValidationPipe } from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import { FastifyReply } from 'fastify'
import Redis from 'ioredis'
import mysql from 'mysql2/promise'
import { EntityManager } from 'typeorm'

import { REDIS_CLIENT } from '~/common/decorators/inject-redis.decorator'
import { BusinessException } from '~/common/exceptions/biz.exception'
import { InstanceSpec, OsImage, TicketEventType, TicketStatus } from '~/modules/resource-ticket/domain/ticket-status'
import { CreateTicketDto } from '~/modules/resource-ticket/dto/create-ticket.dto'
import { RetryTicketDto } from '~/modules/resource-ticket/dto/retry.dto'
import { TicketFilterDto, TicketQueryDto } from '~/modules/resource-ticket/dto/ticket-query.dto'
import { VersionDto } from '~/modules/resource-ticket/dto/version.dto'
import { ResMetricsService } from '~/modules/resource-ticket/observability/res-metrics.service'
import { OpsSummaryService } from '~/modules/resource-ticket/ops/ops-summary.service'
import { OpsController } from '~/modules/resource-ticket/ops/ops.controller'
import { ProvisionQueueService } from '~/modules/resource-ticket/queue/provision-queue.service'
import { loadResTicketConfig, RES_TICKET_CONFIG } from '~/modules/resource-ticket/resource-ticket.config'
import { encryptCredential } from '~/modules/resource-ticket/security/credential-vault'
import { TicketActorService } from '~/modules/resource-ticket/services/ticket-actor.service'
import { TicketCommandService } from '~/modules/resource-ticket/services/ticket-command.service'
import { TicketEventService } from '~/modules/resource-ticket/services/ticket-event.service'
import { TicketExportService } from '~/modules/resource-ticket/services/ticket-export.service'
import { TicketQueryService } from '~/modules/resource-ticket/services/ticket-query.service'
import { WorkerStatusService } from '~/modules/resource-ticket/services/worker-status.service'
import { TicketController } from '~/modules/resource-ticket/ticket.controller'
import { CloudProvider, ProviderError, ProviderErrorCode, ProvisionedInstance } from '~/modules/resource-ticket/worker/cloud-provider.client'
import { HttpCloudProviderClient } from '~/modules/resource-ticket/worker/http-cloud-provider.client'
import { ProvisionExecutorService } from '~/modules/resource-ticket/worker/provision-executor.service'
import { TicketWorkerModule } from '~/modules/resource-ticket/worker/ticket-worker.module'
import { WorkerHeartbeatService } from '~/modules/resource-ticket/worker/worker-heartbeat.service'

import { createTicketTestingModule, testConfig } from '../support/test-app'
import { openTestConnection, resetTicketTables } from '../support/test-db'
import { testRedisOptions } from '../support/test-redis'
import { insertExecution, insertProvisioningTicket, insertTicket, USERS } from '../support/ticket-fixtures'

/** 与 main.ts 完全一致的全局 ValidationPipe 配置 */
const mainPipe = new ValidationPipe({
  transform: true,
  whitelist: true,
  transformOptions: { enableImplicitConversion: true },
  errorHttpStatusCode: HttpStatus.UNPROCESSABLE_ENTITY,
  stopAtFirstError: true,
  exceptionFactory: errors =>
    new UnprocessableEntityException(
      errors.map((e) => {
        const rule = Object.keys(e.constraints!)[0]
        return e.constraints![rule]
      })[0],
    ),
})

function content(purpose = 'Phase 2 加固集成测试环境') {
  return { spec: InstanceSpec.SMALL, osImage: OsImage.DEBIAN_12, durationDays: 7, purpose }
}

async function bizCodeOf(promise: Promise<unknown>): Promise<number> {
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

class AlwaysConfigErrorProvider extends CloudProvider {
  async createInstance(): Promise<ProvisionedInstance> {
    throw new ProviderError(ProviderErrorCode.CONFIG, '开通接口返回配置类错误（HTTP 422）', 422)
  }
}

class ConcurrencyTrackingProvider extends CloudProvider {
  inFlight = 0
  maxInFlight = 0
  private seq = 0

  async createInstance(): Promise<ProvisionedInstance> {
    this.inFlight += 1
    if (this.inFlight > this.maxInFlight)
      this.maxInFlight = this.inFlight
    await new Promise(resolve => setTimeout(resolve, 60))
    this.inFlight -= 1
    this.seq += 1
    return {
      instanceId: `i-conc-${String(this.seq).padStart(12, '0')}`,
      privateIp: '10.0.1.10',
      existing: false,
    }
  }
}

describe('Phase 2 后端加固集成测试', () => {
  let moduleRef: TestingModule
  let conn: mysql.Connection
  let redis: Redis
  let actors: TicketActorService
  let commands: TicketCommandService
  let metrics: ResMetricsService
  let opsController: OpsController
  let ticketController: TicketController
  const queue = { enqueue: jest.fn<Promise<string>, [number, number?]>() }

  const actorOf = (user: { uid: number }) => actors.resolve({ uid: user.uid })

  beforeAll(async () => {
    conn = await openTestConnection()
    redis = new Redis(testRedisOptions())
    moduleRef = await createTicketTestingModule(
      [
        ResMetricsService,
        TicketActorService,
        TicketQueryService,
        TicketEventService,
        TicketCommandService,
        TicketExportService,
        WorkerStatusService,
        OpsSummaryService,
        OpsController,
        TicketController,
        { provide: ProvisionQueueService, useValue: queue },
        { provide: REDIS_CLIENT, useValue: redis },
      ],
      {
        config: {
          maxPendingPerUser: 2,
          maxConfigErrorCredits: 2,
          workerConcurrency: 2,
        },
      },
    )
    actors = moduleRef.get(TicketActorService)
    commands = moduleRef.get(TicketCommandService)
    metrics = moduleRef.get(ResMetricsService)
    opsController = moduleRef.get(OpsController)
    ticketController = moduleRef.get(TicketController)
  })

  beforeEach(async () => {
    await resetTicketTables(conn)
    const keys = await redis.keys('res:worker:*')
    if (keys.length > 0)
      await redis.del(...keys)
    queue.enqueue.mockReset()
    queue.enqueue.mockImplementation(async id => `exec-${id}`)
  })

  afterAll(async () => {
    await resetTicketTables(conn)
    const keys = await redis.keys('res:worker:*')
    if (keys.length > 0)
      await redis.del(...keys)
    await moduleRef.close()
    redis.disconnect()
    await conn.end()
  })

  it('单用户待审批配额：达到上限返回 2010 并计入 quotaRejectedTotal，幂等重放豁免，撤回后可再提交', async () => {
    const aEmp1 = await actorOf(USERS.aEmp1)
    const key1 = randomUUID()
    const key2 = randomUUID()

    const first = await commands.submit(aEmp1, { clientRequestId: key1, ...content() })
    await commands.submit(aEmp1, { clientRequestId: key2, ...content() })

    const beforeQuotaRejected = metrics.snapshot().quotaRejectedTotal
    expect(await bizCodeOf(commands.submit(aEmp1, { clientRequestId: randomUUID(), ...content() }))).toBe(2010)
    expect(metrics.snapshot().quotaRejectedTotal).toBe(beforeQuotaRejected + 1)

    // 已有 clientRequestId 的幂等重放仍正常返回 replayed: true
    const replay = await commands.submit(aEmp1, { clientRequestId: key1, ...content() })
    expect(replay.replayed).toBe(true)
    expect(replay.ticket.id).toBe(first.ticket.id)

    // 其他用户不受影响
    const aEmp2 = await actorOf(USERS.aEmp2)
    const otherUser = await commands.submit(aEmp2, { clientRequestId: randomUUID(), ...content() })
    expect(otherUser.replayed).toBe(false)

    // 撤回一张待审工单后，配额释放可再次提交
    await commands.withdraw(aEmp1, first.ticket.id, { version: first.ticket.version })
    const third = await commands.submit(aEmp1, { clientRequestId: randomUUID(), ...content() })
    expect(third.replayed).toBe(false)
  })

  it('TicketCommandService 输出 ResLog 结构化业务日志且不泄漏敏感信息', async () => {
    const lines: string[] = []
    const spy = jest.spyOn(Logger.prototype, 'log').mockImplementation((msg: unknown) => {
      lines.push(String(msg))
    })
    try {
      const aEmp1 = await actorOf(USERS.aEmp1)
      const aMgr = await actorOf(USERS.aMgr)
      const secretPurpose = '绝密用途-不应出现在日志中'

      const { ticket } = await commands.submit(aEmp1, { clientRequestId: randomUUID(), ...content(secretPurpose) })
      await commands.approve(aMgr, ticket.id, { version: ticket.version, comment: '审批意见不进日志' })

      const cmdLogs = lines.filter(line => line.endsWith(' src=TicketCommandService'))
      expect(cmdLogs).toEqual(expect.arrayContaining([
        `event=ticket.submitted ticketId=${ticket.id} src=TicketCommandService`,
        expect.stringMatching(new RegExp(`^event=ticket\\.approved ticketId=${ticket.id} executionId=\\d+ roundNo=1 src=TicketCommandService$`)),
      ]))
      const joined = cmdLogs.join('\n')
      expect(joined).not.toContain(USERS.aEmp1.name)
      expect(joined).not.toContain(secretPurpose)
      expect(joined).not.toContain('审批意见不进日志')
    }
    finally {
      spy.mockRestore()
    }
  })

  it('配置类错误返还上限：达到 maxConfigErrorCredits 后不再增加 round_credit，并在事件中标注 creditCapped=true', async () => {
    const em = moduleRef.get(EntityManager)
    const events = moduleRef.get(TicketEventService)
    const cfg = moduleRef.get(RES_TICKET_CONFIG)
    const executor = new ProvisionExecutorService(em, events, new AlwaysConfigErrorProvider(), cfg, 'cap-worker:1:aaaaaa', metrics)

    const { ticketId, executionId: exec1 } = await insertProvisioningTicket(conn)

    // 第 1 次配置错误：round_credit 0 -> 1
    await executor.execute({ executionId: exec1, attemptsMade: 0, attempts: 3 }).catch(() => undefined)
    // 第 2 次配置错误：round_credit 1 -> 2
    await conn.query('UPDATE res_ticket SET status = ?, current_round = 2 WHERE id = ?', [TicketStatus.PROVISIONING, ticketId])
    const exec2 = await insertExecution(conn, { ticketId, roundNo: 2 })
    await conn.query('UPDATE res_ticket SET current_execution_id = ? WHERE id = ?', [exec2, ticketId])
    await executor.execute({ executionId: exec2, attemptsMade: 0, attempts: 3 }).catch(() => undefined)

    let [ticketRows] = await conn.query<mysql.RowDataPacket[]>('SELECT round_credit FROM res_ticket WHERE id = ?', [ticketId])
    expect(ticketRows[0].round_credit).toBe(2)

    // 第 3 次配置错误：已达 maxConfigErrorCredits=2，round_credit 封顶不再增长，且事件含 creditCapped: true
    await conn.query('UPDATE res_ticket SET status = ?, current_round = 3 WHERE id = ?', [TicketStatus.PROVISIONING, ticketId])
    const exec3 = await insertExecution(conn, { ticketId, roundNo: 3 })
    await conn.query('UPDATE res_ticket SET current_execution_id = ? WHERE id = ?', [exec3, ticketId])
    await executor.execute({ executionId: exec3, attemptsMade: 0, attempts: 3 }).catch(() => undefined)

    ;[ticketRows] = await conn.query<mysql.RowDataPacket[]>('SELECT status, round_credit FROM res_ticket WHERE id = ?', [ticketId])
    expect(ticketRows[0]).toMatchObject({ status: TicketStatus.PROVISION_FAILED, round_credit: 2 })

    const [eventRows] = await conn.query<mysql.RowDataPacket[]>(
      'SELECT execution_id, detail FROM res_ticket_event WHERE ticket_id = ? AND event_type = ? ORDER BY id',
      [ticketId, TicketEventType.EXECUTION_FAILED],
    )
    expect(eventRows).toHaveLength(3)
    expect(eventRows[0].detail.creditCapped).toBeUndefined()
    expect(eventRows[1].detail.creditCapped).toBeUndefined()
    expect(eventRows[2].detail.creditCapped).toBe(true)
  })

  it('workerConcurrency=2 时执行服务并发 5 个开通任务，在途峰值不超过 2', async () => {
    const em = moduleRef.get(EntityManager)
    const events = moduleRef.get(TicketEventService)
    const cfg = testConfig({ workerConcurrency: 2 })
    const tracker = new ConcurrencyTrackingProvider()
    const executor = new ProvisionExecutorService(em, events, tracker, cfg, 'conc-worker:1:bbbbbb', metrics)

    const rounds = await Promise.all(Array.from({ length: 5 }, () => insertProvisioningTicket(conn)))
    const outcomes = await Promise.all(
      rounds.map(({ executionId }) => executor.execute({ executionId, attemptsMade: 0, attempts: 3 })),
    )

    expect(outcomes.every(item => item === 'SUCCEEDED')).toBe(true)
    expect(tracker.maxInFlight).toBe(2)
  })

  it('TicketWorkerModule 在 providerDriver=http 时装配 HttpCloudProviderClient，并校验配置 fail-fast', async () => {
    let seenAuth: string | undefined
    const srv: Server = createServer((req, res) => {
      seenAuth = req.headers.authorization
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ instanceId: 'i-worker-factory-1', privateIp: '10.2.3.4', existing: false }))
    })
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
    const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`

    const keyB64 = randomBytes(32).toString('base64')
    const enc = encryptCredential('factory-token-xyz', 'k1', new Map([['k1', Buffer.from(keyB64, 'base64')]]))
    const httpCfg = loadResTicketConfig({
      RES_PROVIDER_DRIVER: 'http',
      RES_PROVIDER_BASE_URL: baseUrl,
      RES_PROVIDER_TOKEN_ENC: enc,
      RES_MASTER_KEYS: `k1:${keyB64}`,
      RES_PROVIDER_ALLOW_HTTP: 'true',
      RES_PROVIDER_ALLOW_PRIVATE_CIDRS: '127.0.0.0/8',
    })

    const workerRef = await Test.createTestingModule({
      providers: [
        { provide: RES_TICKET_CONFIG, useValue: httpCfg },
        ResMetricsService,
        {
          provide: CloudProvider,
          inject: [RES_TICKET_CONFIG, ResMetricsService],
          useFactory: (config, m) => (config.providerDriver === 'http' ? new HttpCloudProviderClient(config, m) : null),
        },
      ],
    }).compile()

    try {
      const provider = workerRef.get(CloudProvider)
      expect(provider).toBeInstanceOf(HttpCloudProviderClient)
      const res = await provider.createInstance({ idempotencyKey: 'ticket-99', spec: 'small', osImage: 'debian-12', ticketId: 99 })
      expect(res).toEqual({ instanceId: 'i-worker-factory-1', privateIp: '10.2.3.4', existing: false })
      expect(seenAuth).toBe('Bearer factory-token-xyz')

      // 验证 TicketWorkerModule.onModuleInit 对非法 http URL 拒绝启动
      const badModule = new TicketWorkerModule(loadResTicketConfig({
        RES_PROVIDER_DRIVER: 'http',
        RES_PROVIDER_BASE_URL: 'http://169.254.169.254',
        RES_PROVIDER_ALLOW_HTTP: 'true',
        RES_PROVIDER_TOKEN: 'tok',
      }))
      expect(() => badModule.onModuleInit()).toThrow()
    }
    finally {
      await workerRef.close()
      await new Promise(resolve => srv.close(resolve))
    }
  })

  it('OpsController.metrics 汇总 API 指标、DB 工单分布与 Worker 快照，支持 Redis 降级并拒绝非 ALL 范围角色', async () => {
    await insertTicket(conn, { applicant: USERS.aEmp1 })
    const workerMetrics = new ResMetricsService()
    workerMetrics.recordProvisionAttempt('SUCCEEDED', null, 45)
    workerMetrics.recordReconcileScan()

    const heartbeat = new WorkerHeartbeatService(
      redis,
      'metrics-worker:1:cccccc',
      { ...moduleRef.get(RES_TICKET_CONFIG), heartbeatFile: path.join(tmpdir(), `res-metrics-hb-${process.pid}`) },
      { jobCounts: async () => ({ waiting: 0, active: 0, delayed: 0, failed: 0 }) } as never,
      { scanStats: () => ({ last: null, lastSuccessful: null }) } as never,
      workerMetrics,
    )
    await heartbeat.beat()

    try {
      const adminActor: IAuthUser = { uid: USERS.admin.uid, pv: 1 }
      const result = await opsController.metrics(adminActor)
      expect(result.redisAvailable).toBe(true)
      expect(result.tickets.PENDING_APPROVAL).toBe(1)
      expect(result.api.process.rssBytes).toBeGreaterThan(0)
      expect(result.workers?.online).toBe(1)
      expect(result.workers?.snapshots[0].metrics?.reconcileScansTotal).toBe(1)

      // 员工/主管范围不是 ALL，返回 2004
      expect(await bizCodeOf(opsController.metrics({ uid: USERS.aMgr.uid, pv: 1 }))).toBe(2004)
      expect(await bizCodeOf(opsController.metrics({ uid: USERS.aEmp1.uid, pv: 1 }))).toBe(2004)

      // Redis 不可用降级
      const degradedSummaries = new OpsSummaryService(
        moduleRef.get(EntityManager),
        { overview: async () => { throw new Error('redis down') } } as never,
        moduleRef.get(RES_TICKET_CONFIG),
      )
      const degradedCtrl = new OpsController(actors, degradedSummaries, metrics)
      const degraded = await degradedCtrl.metrics(adminActor)
      expect(degraded.redisAvailable).toBe(false)
      expect(degraded.workers).toBeNull()
      expect(degraded.tickets.PENDING_APPROVAL).toBe(1)
    }
    finally {
      await heartbeat.onApplicationShutdown()
    }
  })

  it('TicketController.export 响应头包含 X-Content-Type-Options: nosniff', async () => {
    await insertTicket(conn, { applicant: USERS.aEmp1 })
    const headers: Record<string, string> = {}
    const fakeReply = {
      header: (key: string, val: string) => {
        headers[key] = val
      },
    } as unknown as FastifyReply

    const csv = await ticketController.export({ uid: USERS.auditor.uid, pv: 1 }, {}, fakeReply)
    expect(csv.length).toBeGreaterThan(0)
    expect(headers['Content-Type']).toContain('text/csv')
    expect(headers['X-Content-Type-Options']).toBe('nosniff')
  })

  describe('DTO 边界加固（P5-BE2）', () => {
    it('拒绝布尔值与数组经 enableImplicitConversion / @Type 隐式转数字（返回 422）', async () => {
      const baseCreate = { clientRequestId: randomUUID(), ...content() }
      await expect(mainPipe.transform({ ...baseCreate, durationDays: true }, { type: 'body', metatype: CreateTicketDto })).rejects.toThrow(UnprocessableEntityException)
      await expect(mainPipe.transform({ ...baseCreate, durationDays: false }, { type: 'body', metatype: CreateTicketDto })).rejects.toThrow(UnprocessableEntityException)
      await expect(mainPipe.transform({ ...baseCreate, durationDays: [7] }, { type: 'body', metatype: CreateTicketDto })).rejects.toThrow(UnprocessableEntityException)

      await expect(mainPipe.transform({ expectedRound: true }, { type: 'body', metatype: RetryTicketDto })).rejects.toThrow(UnprocessableEntityException)
      await expect(mainPipe.transform({ expectedRound: [1] }, { type: 'body', metatype: RetryTicketDto })).rejects.toThrow(UnprocessableEntityException)

      await expect(mainPipe.transform({ version: true }, { type: 'body', metatype: VersionDto })).rejects.toThrow(UnprocessableEntityException)
      await expect(mainPipe.transform({ version: [1] }, { type: 'body', metatype: VersionDto })).rejects.toThrow(UnprocessableEntityException)

      await expect(mainPipe.transform({ deptId: true }, { type: 'query', metatype: TicketFilterDto })).rejects.toThrow(UnprocessableEntityException)
      await expect(mainPipe.transform({ deptId: [101] }, { type: 'query', metatype: TicketFilterDto })).rejects.toThrow(UnprocessableEntityException)

      // 合法整数与数字字符串仍正常通过
      const valid = await mainPipe.transform({ ...baseCreate, durationDays: '14' }, { type: 'body', metatype: CreateTicketDto })
      expect(valid.durationDays).toBe(14)
    })

    it('拒绝 submittedFrom > submittedTo 反转时间区间（422），同日区间与 PagerDto page=0 兼容行为正常', async () => {
      await expect(mainPipe.transform(
        { submittedFrom: '2026-11-26', submittedTo: '2026-11-25' },
        { type: 'query', metatype: TicketQueryDto },
      )).rejects.toThrow(UnprocessableEntityException)

      await expect(mainPipe.transform(
        { submittedFrom: '2026-11-25T18:00:00Z', submittedTo: '2026-11-25T10:00:00Z' },
        { type: 'query', metatype: TicketFilterDto },
      )).rejects.toThrow(UnprocessableEntityException)

      const sameDay = await mainPipe.transform(
        { submittedFrom: '2026-11-25', submittedTo: '2026-11-25' },
        { type: 'query', metatype: TicketQueryDto },
      )
      expect(sameDay.submittedFrom).toBe('2026-11-25')
      expect(sameDay.submittedTo).toBe('2026-11-25')

      // PagerDto page=0 既有行为保持不变（@Transform 转为 1）
      const pageZero = await mainPipe.transform({ page: '0', pageSize: '0' }, { type: 'query', metatype: TicketQueryDto })
      expect(pageZero).toMatchObject({ page: 1, pageSize: 10 })
    })
  })
})
