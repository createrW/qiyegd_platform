/**
 * U5：工单命令（真实 MySQL，qiyegd_test）。投递服务以替身注入，真实入队由 U7 的集成测试覆盖。
 */
import { randomUUID } from 'node:crypto'

import { getQueueToken } from '@nestjs/bull'
import { ArgumentMetadata, Logger, ValidationPipe } from '@nestjs/common'
import { TestingModule } from '@nestjs/testing'
import mysql from 'mysql2/promise'
import { EntityManager, QueryFailedError } from 'typeorm'

import { BusinessException } from '~/common/exceptions/biz.exception'
import { ROLE_MANAGER } from '~/modules/resource-ticket/domain/ticket-scope'
import {
  ExecutionStatus,
  ExecutionTrigger,
  InstanceSpec,
  OsImage,
  TicketEventType,
  TicketStatus,
} from '~/modules/resource-ticket/domain/ticket-status'
import { CreateTicketDto } from '~/modules/resource-ticket/dto/create-ticket.dto'
import { RejectTicketDto } from '~/modules/resource-ticket/dto/decision.dto'
import { ResetRoundsDto } from '~/modules/resource-ticket/dto/reset-rounds.dto'
import { UpdateTicketDto } from '~/modules/resource-ticket/dto/update-ticket.dto'
import { VersionDto } from '~/modules/resource-ticket/dto/version.dto'
import { ProvisionQueueService } from '~/modules/resource-ticket/queue/provision-queue.service'
import { PROVISION_QUEUE } from '~/modules/resource-ticket/resource-ticket.constants'
import { TicketActorService } from '~/modules/resource-ticket/services/ticket-actor.service'
import { TicketCommandService } from '~/modules/resource-ticket/services/ticket-command.service'
import { TicketEventService } from '~/modules/resource-ticket/services/ticket-event.service'
import { TicketQueryService } from '~/modules/resource-ticket/services/ticket-query.service'

import { createTicketTestingModule } from '../support/test-app'
import { openTestConnection, resetTicketTables } from '../support/test-db'
import { insertExecution, insertTicket, USERS } from '../support/ticket-fixtures'

const NOT_FOUND = 2001
const STATE_CONFLICT = 2002
const VERSION_CONFLICT = 2003
const FORBIDDEN = 2004
const SELF_APPROVAL = 2005
const RETRY_LIMIT = 2006
const IDEMPOTENCY_CONFLICT = 2007

/** 与 main.ts 的全局 ValidationPipe 选项一致（白名单剔除未声明字段） */
const pipe = new ValidationPipe({
  transform: true,
  whitelist: true,
  transformOptions: { enableImplicitConversion: true },
  stopAtFirstError: true,
})
const body = (metatype: ArgumentMetadata['metatype']): ArgumentMetadata => ({ type: 'body', metatype })

/** 成功返回 0，业务异常返回业务码，其他异常原样抛出 */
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

function content(purpose = '订单服务联调与压测环境') {
  return { spec: InstanceSpec.SMALL, osImage: OsImage.DEBIAN_12, durationDays: 7, purpose }
}

describe('工单命令（U5）', () => {
  let moduleRef: TestingModule
  let conn: mysql.Connection
  let actors: TicketActorService
  let commands: TicketCommandService
  const queue = { enqueue: jest.fn<Promise<string>, [number, number?]>() }

  const actorOf = (user: { uid: number }, roles?: string[]) => actors.resolve({ uid: user.uid, roles })

  async function ticketRow(id: number): Promise<mysql.RowDataPacket> {
    const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT * FROM res_ticket WHERE id = ?', [id])
    return rows[0]
  }

  async function countOf(table: string, ticketId: number): Promise<number> {
    const [rows] = await conn.query<mysql.RowDataPacket[]>(`SELECT COUNT(*) AS n FROM \`${table}\` WHERE ticket_id = ?`, [ticketId])
    return Number(rows[0].n)
  }

  async function eventTypes(ticketId: number): Promise<string[]> {
    const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT event_type FROM res_ticket_event WHERE ticket_id = ? ORDER BY id', [ticketId])
    return rows.map(row => row.event_type)
  }

  async function executions(ticketId: number): Promise<mysql.RowDataPacket[]> {
    const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT * FROM res_ticket_execution WHERE ticket_id = ? ORDER BY round_no', [ticketId])
    return rows
  }

  beforeAll(async () => {
    conn = await openTestConnection()
    moduleRef = await createTicketTestingModule([
      TicketActorService,
      TicketQueryService,
      TicketEventService,
      TicketCommandService,
      { provide: ProvisionQueueService, useValue: queue },
    ])
    actors = moduleRef.get(TicketActorService)
    commands = moduleRef.get(TicketCommandService)
  })

  beforeEach(async () => {
    await resetTicketTables(conn)
    queue.enqueue.mockReset()
    queue.enqueue.mockImplementation(async executionId => `exec-${executionId}`)
  })

  afterAll(async () => {
    await resetTicketTables(conn)
    await conn.end()
    await moduleRef.close()
  })

  describe('提交', () => {
    it('covers AE2：同一幂等键、同一内容并发 20 次提交只生成 1 张工单与 1 条提交事件，返回同一工单', async () => {
      const aEmp1 = await actorOf(USERS.aEmp1)
      const dto = { clientRequestId: randomUUID(), ...content() }

      const results = await Promise.all(Array.from({ length: 20 }, () => commands.submit(aEmp1, { ...dto })))

      const ids = [...new Set(results.map(result => result.ticket.id))]
      expect(ids).toHaveLength(1)
      expect(results.filter(result => !result.replayed)).toHaveLength(1)
      const [rows] = await conn.query<mysql.RowDataPacket[]>(
        'SELECT COUNT(*) AS n FROM res_ticket WHERE applicant_id = ? AND client_request_id = ?',
        [USERS.aEmp1.uid, dto.clientRequestId],
      )
      expect(Number(rows[0].n)).toBe(1)
      expect(await eventTypes(ids[0])).toEqual([TicketEventType.SUBMITTED])
    })

    it('covers AE2：同一幂等键提交不同内容返回 2007，不新增工单', async () => {
      const aEmp1 = await actorOf(USERS.aEmp1)
      const clientRequestId = randomUUID()
      const first = await commands.submit(aEmp1, { clientRequestId, ...content() })

      expect(await codeOf(commands.submit(aEmp1, { clientRequestId, ...content('换了一个用途说明') }))).toBe(IDEMPOTENCY_CONFLICT)

      const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT id FROM res_ticket WHERE applicant_id = ?', [USERS.aEmp1.uid])
      expect(rows.map(row => row.id)).toEqual([first.ticket.id])
    })

    it('提交附带状态、部门、申请人等受保护字段时被白名单剔除，部门快照取自服务端', async () => {
      const aEmp1 = await actorOf(USERS.aEmp1)
      const dto: CreateTicketDto = await pipe.transform(
        { clientRequestId: randomUUID(), ...content(), status: TicketStatus.PROVISIONED, applicantDeptId: 102, applicantId: 1, currentRound: 3, version: 9 },
        body(CreateTicketDto),
      )
      for (const field of ['status', 'applicantDeptId', 'applicantId', 'currentRound', 'version'])
        expect(dto).not.toHaveProperty(field)

      const { ticket } = await commands.submit(aEmp1, dto)
      const row = await ticketRow(ticket.id)
      expect(row).toMatchObject({
        status: TicketStatus.PENDING_APPROVAL,
        applicant_id: USERS.aEmp1.uid,
        applicant_dept_id: USERS.aEmp1.deptId,
        current_round: 0,
        version: 1,
      })
      expect(ticket.allowedActions).toEqual(expect.arrayContaining(['EDIT', 'WITHDRAW']))
    })
  })

  describe('审批', () => {
    it('计划 003 KTD9：审批事务第一次提交前遇到死锁会整笔重试，最终只有一条审批记录、一条审批事件与一次入队', async () => {
      const id = await insertTicket(conn, { applicant: USERS.aEmp1 })
      const aMgr = await actorOf(USERS.aMgr)
      const { version } = await ticketRow(id)
      const em = moduleRef.get(EntityManager)
      type Work = (manager: EntityManager) => Promise<unknown>
      const realTransaction = em.transaction.bind(em) as (work: Work) => Promise<unknown>
      const warnings: string[] = []
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation((message: unknown) => {
        warnings.push(String(message))
      })
      let calls = 0
      const transactionSpy = jest.spyOn(em, 'transaction').mockImplementation(((work: Work) => {
        calls += 1
        if (calls > 1)
          return realTransaction(work)
        // 第一次：业务写入照常执行，提交前抛出死锁，事务整笔回滚
        return realTransaction(async (manager) => {
          await work(manager)
          throw new QueryFailedError('COMMIT', [], Object.assign(new Error('Deadlock found when trying to get lock'), { code: 'ER_LOCK_DEADLOCK', errno: 1213 }))
        })
      }) as unknown as typeof em.transaction)

      try {
        await commands.approve(aMgr, id, { version, comment: '同意' })
      }
      finally {
        transactionSpy.mockRestore()
        warnSpy.mockRestore()
      }

      expect(calls).toBe(2)
      expect(await countOf('res_ticket_approval', id)).toBe(1)
      expect(await eventTypes(id)).toEqual([TicketEventType.APPROVED, TicketEventType.EXECUTION_QUEUED])
      expect(await executions(id)).toHaveLength(1)
      expect(queue.enqueue).toHaveBeenCalledTimes(1)
      expect(warnings.filter(line => line.startsWith('event=tx.retry '))).toEqual([
        expect.stringMatching(/^event=tx\.retry errorCode=ER_LOCK_DEADLOCK delayMs=\d+ op=approve retry=1 src=TransactionRetry$/),
      ])
    })

    it('covers AE3：同部门两名主管并发 10 次同意夹杂 2 次驳回，恰好 1 次成功，审批记录 1 条、执行轮次至多 1 个', async () => {
      const id = await insertTicket(conn, { applicant: USERS.aEmp1 })
      const aMgr = await actorOf(USERS.aMgr)
      // A 部门的第二名主管：以主管角色解析同部门员工
      const secondMgr = await actorOf(USERS.aEmp2, [ROLE_MANAGER])
      const { version } = await ticketRow(id)

      const calls = [
        ...Array.from({ length: 10 }, (_, index) => () => commands.approve(index % 2 ? aMgr : secondMgr, id, { version })),
        () => commands.reject(aMgr, id, { version, comment: '资源紧张，暂缓' }),
        () => commands.reject(secondMgr, id, { version, comment: '用途描述不清' }),
      ]
      const codes = await Promise.all(calls.map(call => codeOf(call())))

      expect(codes.filter(code => code === 0)).toHaveLength(1)
      expect(codes.filter(code => code !== 0).every(code => code === STATE_CONFLICT)).toBe(true)
      expect(await countOf('res_ticket_approval', id)).toBe(1)
      const row = await ticketRow(id)
      expect(row.version).toBe(version + 1)
      if (row.status === TicketStatus.PROVISIONING) {
        expect(await executions(id)).toHaveLength(1)
        expect(queue.enqueue).toHaveBeenCalledTimes(1)
        expect(await eventTypes(id)).toEqual([TicketEventType.APPROVED, TicketEventType.EXECUTION_QUEUED])
      }
      else {
        expect(row.status).toBe(TicketStatus.REJECTED)
        expect(await executions(id)).toHaveLength(0)
        expect(queue.enqueue).not.toHaveBeenCalled()
        expect(await eventTypes(id)).toEqual([TicketEventType.REJECTED])
      }
    })

    it('covers AE4：携带过期 version 的同意返回 2003，携带最新 version 成功并创建第 1 轮执行', async () => {
      const aEmp1 = await actorOf(USERS.aEmp1)
      const aMgr = await actorOf(USERS.aMgr)
      const { ticket } = await commands.submit(aEmp1, { clientRequestId: randomUUID(), ...content() })
      const edited = await commands.edit(aEmp1, ticket.id, { ...content('改为中规格'), spec: InstanceSpec.MEDIUM, version: ticket.version })
      expect(edited.version).toBe(ticket.version + 1)
      expect(edited.spec).toBe(InstanceSpec.MEDIUM)

      expect(await codeOf(commands.approve(aMgr, ticket.id, { version: ticket.version }))).toBe(VERSION_CONFLICT)
      expect(await countOf('res_ticket_approval', ticket.id)).toBe(0)

      const approved = await commands.approve(aMgr, ticket.id, { version: edited.version, comment: '同意' })
      expect(approved).toMatchObject({ status: TicketStatus.PROVISIONING, currentRound: 1, version: edited.version + 1 })
      const [execution] = await executions(ticket.id)
      expect(execution).toMatchObject({
        round_no: 1,
        status: ExecutionStatus.QUEUED,
        trigger: ExecutionTrigger.APPROVAL,
        job_id: `exec-${execution.id}`,
        max_attempts: 3,
        failed_attempts: 0,
      })
      expect((await ticketRow(ticket.id)).current_execution_id).toBe(execution.id)
      expect(queue.enqueue).toHaveBeenCalledWith(execution.id)
      expect(await eventTypes(ticket.id)).toEqual([
        TicketEventType.SUBMITTED,
        TicketEventType.UPDATED,
        TicketEventType.APPROVED,
        TicketEventType.EXECUTION_QUEUED,
      ])
    })

    it('同意与撤回并发时只有一个成功，不会出现“已撤回却有执行轮次”', async () => {
      const aEmp1 = await actorOf(USERS.aEmp1)
      const aMgr = await actorOf(USERS.aMgr)
      for (let round = 0; round < 6; round++) {
        const id = await insertTicket(conn, { applicant: USERS.aEmp1 })
        const { version } = await ticketRow(id)
        const codes = await Promise.all([
          codeOf(commands.approve(aMgr, id, { version })),
          codeOf(commands.withdraw(aEmp1, id, { version })),
        ])
        expect(codes.filter(code => code === 0)).toHaveLength(1)
        expect(codes.filter(code => code !== 0)).toEqual([STATE_CONFLICT])
        const row = await ticketRow(id)
        const rounds = await executions(id)
        if (row.status === TicketStatus.WITHDRAWN)
          expect(rounds).toHaveLength(0)
        else
          expect(row.status === TicketStatus.PROVISIONING && rounds.length === 1).toBe(true)
      }
    })

    it('covers AE11：主管同意或驳回本人工单返回 2005，工单保持待审批', async () => {
      const id = await insertTicket(conn, { applicant: USERS.aMgr })
      const aMgr = await actorOf(USERS.aMgr)
      const before = await ticketRow(id)

      expect(await codeOf(commands.approve(aMgr, id, { version: before.version }))).toBe(SELF_APPROVAL)
      expect(await codeOf(commands.reject(aMgr, id, { version: before.version, comment: '自己驳回自己' }))).toBe(SELF_APPROVAL)

      const after = await ticketRow(id)
      expect(after).toMatchObject({ status: TicketStatus.PENDING_APPROVAL, version: before.version })
      expect(await eventTypes(id)).toEqual([])
    })

    it('驳回写入审批记录与驳回事件，工单进入终态', async () => {
      const id = await insertTicket(conn, { applicant: USERS.aEmp1 })
      const aMgr = await actorOf(USERS.aMgr)
      const rejected = await commands.reject(aMgr, id, { version: 1, comment: '本季度预算不足' })
      expect(rejected).toMatchObject({ status: TicketStatus.REJECTED, terminal: true })
      const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT * FROM res_ticket_approval WHERE ticket_id = ?', [id])
      expect(rows[0]).toMatchObject({ decision: 'REJECTED', comment: '本季度预算不足', approver_id: USERS.aMgr.uid, ticket_version: 1 })
      expect(await eventTypes(id)).toEqual([TicketEventType.REJECTED])
      expect(queue.enqueue).not.toHaveBeenCalled()
    })
  })

  describe('越权与身份', () => {
    it('covers AE1：A 主管对 B 部门工单的编辑、撤回、同意、驳回、重试全部返回 2001，B 工单不变', async () => {
      const bPending = await insertTicket(conn, { applicant: USERS.bEmp1 })
      const bFailed = await insertTicket(conn, { applicant: USERS.bEmp1, status: TicketStatus.PROVISION_FAILED, currentRound: 1 })
      const aMgr = await actorOf(USERS.aMgr)
      const before = [await ticketRow(bPending), await ticketRow(bFailed)]

      const codes = [
        await codeOf(commands.edit(aMgr, bPending, { ...content('越权修改'), version: 1 })),
        await codeOf(commands.withdraw(aMgr, bPending, { version: 1 })),
        await codeOf(commands.approve(aMgr, bPending, { version: 1 })),
        await codeOf(commands.reject(aMgr, bPending, { version: 1, comment: '越权驳回' })),
        await codeOf(commands.retry(aMgr, bFailed, { expectedRound: 1 })),
      ]

      expect(codes).toEqual([NOT_FOUND, NOT_FOUND, NOT_FOUND, NOT_FOUND, NOT_FOUND])

      // 范围判定先于版本与状态判定：携带过期 version / expectedRound 也只返回 2001，不泄露工单存在性与状态
      const staleCodes = [
        await codeOf(commands.edit(aMgr, bPending, { ...content('越权修改'), version: 99 })),
        await codeOf(commands.withdraw(aMgr, bPending, { version: 99 })),
        await codeOf(commands.approve(aMgr, bPending, { version: 99 })),
        await codeOf(commands.reject(aMgr, bPending, { version: 99, comment: '越权驳回' })),
        await codeOf(commands.retry(aMgr, bFailed, { expectedRound: 0 })),
        await codeOf(commands.approve(aMgr, bFailed, { version: 1 })),
      ]
      expect(staleCodes).toEqual([NOT_FOUND, NOT_FOUND, NOT_FOUND, NOT_FOUND, NOT_FOUND, NOT_FOUND])
      expect([await ticketRow(bPending), await ticketRow(bFailed)]).toEqual(before)
      for (const id of [bPending, bFailed]) {
        expect(await eventTypes(id)).toEqual([])
        expect(await countOf('res_ticket_approval', id)).toBe(0)
        expect(await executions(id)).toHaveLength(0)
      }
    })

    it('同部门普通员工看不到他人工单，修改与撤回返回 2001', async () => {
      const id = await insertTicket(conn, { applicant: USERS.aEmp1 })
      const aEmp2 = await actorOf(USERS.aEmp2)
      expect(await codeOf(commands.edit(aEmp2, id, { ...content('越权修改'), version: 1 }))).toBe(NOT_FOUND)
      expect(await codeOf(commands.withdraw(aEmp2, id, { version: 1 }))).toBe(NOT_FOUND)
    })

    it('covers AE12：审计员调用提交、编辑、撤回、同意、驳回、重试全部返回 2004；管理员提交返回 2004', async () => {
      const pending = await insertTicket(conn, { applicant: USERS.aEmp1 })
      const failed = await insertTicket(conn, { applicant: USERS.aEmp1, status: TicketStatus.PROVISION_FAILED, currentRound: 1 })
      const auditor = await actorOf(USERS.auditor)
      const admin = await actorOf(USERS.admin)
      expect(admin.deptId).not.toBeNull()
      const before = [await ticketRow(pending), await ticketRow(failed)]

      const codes = [
        await codeOf(commands.submit(auditor, { clientRequestId: randomUUID(), ...content() })),
        await codeOf(commands.edit(auditor, pending, { ...content('审计员修改'), version: 1 })),
        await codeOf(commands.withdraw(auditor, pending, { version: 1 })),
        await codeOf(commands.approve(auditor, pending, { version: 1 })),
        await codeOf(commands.reject(auditor, pending, { version: 1, comment: '审计员驳回' })),
        await codeOf(commands.retry(auditor, failed, { expectedRound: 1 })),
        await codeOf(commands.submit(admin, { clientRequestId: randomUUID(), ...content() })),
      ]

      expect(codes).toEqual([FORBIDDEN, FORBIDDEN, FORBIDDEN, FORBIDDEN, FORBIDDEN, FORBIDDEN, FORBIDDEN])
      expect([await ticketRow(pending), await ticketRow(failed)]).toEqual(before)
      expect(await eventTypes(pending)).toEqual([])
      expect(await eventTypes(failed)).toEqual([])
      const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT COUNT(*) AS n FROM res_ticket WHERE applicant_id IN (?, ?)', [USERS.auditor.uid, USERS.admin.uid])
      expect(Number(rows[0].n)).toBe(0)
    })
  })

  describe('编辑', () => {
    async function eventDetail(ticketId: number, eventType: TicketEventType): Promise<any> {
      const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT detail FROM res_ticket_event WHERE ticket_id = ? AND event_type = ? ORDER BY id', [ticketId, eventType])
      return rows.map(row => row.detail)
    }

    it('编辑成功：version 加 1、内容更新，UPDATED 事件记录修改前后的内容与新版本', async () => {
      const aEmp1 = await actorOf(USERS.aEmp1)
      const { ticket } = await commands.submit(aEmp1, { clientRequestId: randomUUID(), ...content('修改前的用途说明') })

      const edited = await commands.edit(aEmp1, ticket.id, { ...content('修改后的用途说明'), spec: InstanceSpec.LARGE, durationDays: 30, version: ticket.version })

      expect(edited).toMatchObject({ status: TicketStatus.PENDING_APPROVAL, version: ticket.version + 1, spec: InstanceSpec.LARGE, durationDays: 30, purpose: '修改后的用途说明' })
      expect(await ticketRow(ticket.id)).toMatchObject({ version: ticket.version + 1, spec: InstanceSpec.LARGE, duration_days: 30, purpose: '修改后的用途说明' })
      const [detail] = await eventDetail(ticket.id, TicketEventType.UPDATED)
      expect(detail).toMatchObject({
        before: { spec: InstanceSpec.SMALL, durationDays: 7, purpose: '修改前的用途说明' },
        after: { spec: InstanceSpec.LARGE, durationDays: 30, purpose: '修改后的用途说明' },
        version: ticket.version + 1,
      })
    })

    it('编辑携带过期 version 返回 2003，内容与版本保持上一次编辑的结果', async () => {
      const aEmp1 = await actorOf(USERS.aEmp1)
      const { ticket } = await commands.submit(aEmp1, { clientRequestId: randomUUID(), ...content() })
      const first = await commands.edit(aEmp1, ticket.id, { ...content('第一次修改'), version: ticket.version })

      expect(await codeOf(commands.edit(aEmp1, ticket.id, { ...content('基于过期版本的修改'), version: ticket.version }))).toBe(VERSION_CONFLICT)

      expect(await ticketRow(ticket.id)).toMatchObject({ version: first.version, purpose: '第一次修改' })
      expect(await eventTypes(ticket.id)).toEqual([TicketEventType.SUBMITTED, TicketEventType.UPDATED])
    })

    it('工单已审批或已撤回后编辑返回 2002，工单不变', async () => {
      const aEmp1 = await actorOf(USERS.aEmp1)
      const aMgr = await actorOf(USERS.aMgr)
      const approvedId = await insertTicket(conn, { applicant: USERS.aEmp1 })
      const approved = await commands.approve(aMgr, approvedId, { version: 1 })
      const withdrawnId = await insertTicket(conn, { applicant: USERS.aEmp1 })
      const withdrawn = await commands.withdraw(aEmp1, withdrawnId, { version: 1 })

      expect(await codeOf(commands.edit(aEmp1, approvedId, { ...content('审批后修改'), version: approved.version }))).toBe(STATE_CONFLICT)
      expect(await codeOf(commands.edit(aEmp1, withdrawnId, { ...content('撤回后修改'), version: withdrawn.version }))).toBe(STATE_CONFLICT)

      expect(await ticketRow(approvedId)).toMatchObject({ status: TicketStatus.PROVISIONING, version: approved.version, purpose: '集成测试夹具' })
      expect(await ticketRow(withdrawnId)).toMatchObject({ status: TicketStatus.WITHDRAWN, version: withdrawn.version, purpose: '集成测试夹具' })
      expect(await eventDetail(approvedId, TicketEventType.UPDATED)).toEqual([])
    })

    it('编辑与同意并发时只有一个成功：主管同意的内容不会被事后改写', async () => {
      const aEmp1 = await actorOf(USERS.aEmp1)
      const aMgr = await actorOf(USERS.aMgr)
      for (let round = 0; round < 6; round++) {
        const id = await insertTicket(conn, { applicant: USERS.aEmp1, purpose: '同意前的原始内容' })
        const { version } = await ticketRow(id)
        const [editCode, approveCode] = await Promise.all([
          codeOf(commands.edit(aEmp1, id, { ...content('并发中的修改'), version })),
          codeOf(commands.approve(aMgr, id, { version })),
        ])

        expect([editCode, approveCode].filter(code => code === 0)).toHaveLength(1)
        const row = await ticketRow(id)
        if (approveCode === 0) {
          // 同意先生效：工单离开待审批，编辑返回状态冲突
          expect(editCode).toBe(STATE_CONFLICT)
          expect(row).toMatchObject({ status: TicketStatus.PROVISIONING, purpose: '同意前的原始内容' })
          const [approval] = (await conn.query<mysql.RowDataPacket[]>('SELECT ticket_version FROM res_ticket_approval WHERE ticket_id = ?', [id]))[0]
          expect(approval.ticket_version).toBe(version)
        }
        else {
          // 编辑先生效：仍待审批但版本已变，主管基于旧版本的同意返回“内容已被更新”
          expect(approveCode).toBe(VERSION_CONFLICT)
          expect(row).toMatchObject({ status: TicketStatus.PENDING_APPROVAL, purpose: '并发中的修改', version: version + 1 })
          expect(await countOf('res_ticket_approval', id)).toBe(0)
        }
      }
    })
  })

  describe('撤回', () => {
    it('撤回携带过期 version 返回 2003，携带最新 version 成功；不携带 version 被 DTO 校验拒绝', async () => {
      const aEmp1 = await actorOf(USERS.aEmp1)
      const { ticket } = await commands.submit(aEmp1, { clientRequestId: randomUUID(), ...content() })
      const edited = await commands.edit(aEmp1, ticket.id, { ...content('补充用途说明'), version: ticket.version })

      expect(await codeOf(commands.withdraw(aEmp1, ticket.id, { version: ticket.version }))).toBe(VERSION_CONFLICT)
      const withdrawn = await commands.withdraw(aEmp1, ticket.id, { version: edited.version })
      expect(withdrawn).toMatchObject({ status: TicketStatus.WITHDRAWN, terminal: true })
      expect(await eventTypes(ticket.id)).toEqual([TicketEventType.SUBMITTED, TicketEventType.UPDATED, TicketEventType.WITHDRAWN])

      await expect(pipe.transform({}, body(VersionDto))).rejects.toThrow()
      await expect(pipe.transform({ ...content('缺少版本号的修改') }, body(UpdateTicketDto))).rejects.toThrow()
    })
  })

  describe('重试', () => {
    it('covers AE7：开通失败的工单并发 5 次重试只产生 1 个新轮次，其余返回 2002', async () => {
      const id = await insertTicket(conn, { applicant: USERS.aEmp1, status: TicketStatus.PROVISION_FAILED, currentRound: 1 })
      const aEmp1 = await actorOf(USERS.aEmp1)

      const codes = await Promise.all(Array.from({ length: 5 }, () => codeOf(commands.retry(aEmp1, id, { expectedRound: 1 }))))

      expect(codes.filter(code => code === 0)).toHaveLength(1)
      expect(codes.filter(code => code !== 0)).toEqual([STATE_CONFLICT, STATE_CONFLICT, STATE_CONFLICT, STATE_CONFLICT])
      expect(await ticketRow(id)).toMatchObject({ status: TicketStatus.PROVISIONING, current_round: 2 })
      const rounds = await executions(id)
      expect(rounds).toHaveLength(1)
      expect(rounds[0]).toMatchObject({ round_no: 2, trigger: ExecutionTrigger.MANUAL_RETRY, status: ExecutionStatus.QUEUED })
      expect(queue.enqueue).toHaveBeenCalledTimes(1)
      expect(await eventTypes(id)).toEqual([TicketEventType.RETRY_REQUESTED, TicketEventType.EXECUTION_QUEUED])
    })

    it('covers AE7：达到轮次上限返回 2006，不在开通失败状态返回 2002，页面轮次过期返回 2003', async () => {
      const aEmp1 = await actorOf(USERS.aEmp1)
      const atLimit = await insertTicket(conn, { applicant: USERS.aEmp1, status: TicketStatus.PROVISION_FAILED, currentRound: 3 })
      const provisioning = await insertTicket(conn, { applicant: USERS.aEmp1, status: TicketStatus.PROVISIONING, currentRound: 1 })
      const stale = await insertTicket(conn, { applicant: USERS.aEmp1, status: TicketStatus.PROVISION_FAILED, currentRound: 2 })

      expect(await codeOf(commands.retry(aEmp1, atLimit, { expectedRound: 3 }))).toBe(RETRY_LIMIT)
      expect(await codeOf(commands.retry(aEmp1, provisioning, { expectedRound: 1 }))).toBe(STATE_CONFLICT)
      expect(await codeOf(commands.retry(aEmp1, stale, { expectedRound: 1 }))).toBe(VERSION_CONFLICT)
      for (const id of [atLimit, provisioning, stale])
        expect(await executions(id)).toHaveLength(0)
      expect(queue.enqueue).not.toHaveBeenCalled()
    })

    it('计划 003 KTD3：第 3 轮失败、有 1 轮额度时可重试到第 4 轮，视图给出有效上限；第 4 轮失败后返回 2006', async () => {
      const aEmp1 = await actorOf(USERS.aEmp1)
      const credited = await insertTicket(conn, { applicant: USERS.aEmp1, status: TicketStatus.PROVISION_FAILED, currentRound: 3, roundCredit: 1 })

      // 资格预检之外，条件更新的 WHERE 也必须按 3 + round_credit 判断，否则这里会影响 0 行而返回 2006
      const view = await commands.retry(aEmp1, credited, { expectedRound: 3 })
      expect(view).toMatchObject({ status: TicketStatus.PROVISIONING, currentRound: 4, maxRounds: 3, roundLimit: 4, terminal: false })
      expect(await ticketRow(credited)).toMatchObject({ current_round: 4, round_credit: 1 })
      expect((await executions(credited)).map(row => row.round_no)).toEqual([4])

      const usedUp = await insertTicket(conn, { applicant: USERS.aEmp1, status: TicketStatus.PROVISION_FAILED, currentRound: 4, roundCredit: 1 })
      expect(await codeOf(commands.retry(aEmp1, usedUp, { expectedRound: 4 }))).toBe(RETRY_LIMIT)
      expect(await executions(usedUp)).toHaveLength(0)
    })

    it('同部门主管可以重试本部门员工的失败工单', async () => {
      const id = await insertTicket(conn, { applicant: USERS.aEmp1, status: TicketStatus.PROVISION_FAILED, currentRound: 1 })
      const aMgr = await actorOf(USERS.aMgr)
      const view = await commands.retry(aMgr, id, { expectedRound: 1 })
      expect(view).toMatchObject({ status: TicketStatus.PROVISIONING, currentRound: 2 })
    })
  })

  describe('重置轮次与复制再申请（计划 003 U7）', () => {
    const REASON = '云平台容量已扩容，人工确认后重置'

    /** 第 3 轮失败、轮次已用尽的工单，带第 1～3 轮的执行记录（用来确认重置后新轮次不撞唯一键） */
    async function exhaustedTicket(): Promise<number> {
      const id = await insertTicket(conn, { applicant: USERS.aEmp1, status: TicketStatus.PROVISION_FAILED, currentRound: 3 })
      for (const roundNo of [1, 2, 3])
        await insertExecution(conn, { ticketId: id, roundNo, status: ExecutionStatus.FAILED, failedAttempts: 3 })
      return id
    }

    async function resetEvents(ticketId: number): Promise<mysql.RowDataPacket[]> {
      const [rows] = await conn.query<mysql.RowDataPacket[]>(
        'SELECT actor_type, actor_name, from_status, to_status, detail FROM res_ticket_event WHERE ticket_id = ? AND event_type = ? ORDER BY id',
        [ticketId, TicketEventType.ROUNDS_RESET],
      )
      return rows
    }

    /** 等到被 holder 连接的行锁阻塞的请求达到 n 个（取自 performance_schema） */
    async function waitForLockWaiters(holder: mysql.Connection, n: number): Promise<void> {
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const [rows] = await holder.query<mysql.RowDataPacket[]>(
          'SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits '
          + 'WHERE BLOCKING_THREAD_ID = (SELECT THREAD_ID FROM performance_schema.threads WHERE PROCESSLIST_ID = CONNECTION_ID())',
        )
        if (Number(rows[0].n) >= n)
          return
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      throw new Error(`5 秒内没有观察到 ${n} 个等待行锁的请求`)
    }

    it('covers AE4：轮次用尽后管理员重置，round_credit = current_round、版本加 1，事件含原因与前后值；随后申请人重试，新轮次为第 4 轮且不撞唯一键', async () => {
      const id = await exhaustedTicket()
      const before = await ticketRow(id)
      const admin = await actorOf(USERS.admin)
      const aEmp1 = await actorOf(USERS.aEmp1)
      const queries = moduleRef.get(TicketQueryService)
      // 重置前：管理员只有"重置轮次"，申请人只有"复制再申请"
      expect((await queries.getDetail(admin, id)).ticket.allowedActions).toEqual(['RESET_ROUNDS'])
      expect((await queries.getDetail(aEmp1, id)).ticket.allowedActions).toEqual(['COPY'])

      const view = await commands.resetRounds(admin, id, { version: before.version, reason: REASON })

      expect(view).toMatchObject({ status: TicketStatus.PROVISION_FAILED, currentRound: 3, maxRounds: 3, roundLimit: 6, terminal: false, allowedActions: ['RETRY'] })
      expect(await ticketRow(id)).toMatchObject({ status: TicketStatus.PROVISION_FAILED, current_round: 3, round_credit: 3, version: before.version + 1 })
      const [event, ...more] = await resetEvents(id)
      expect(more).toHaveLength(0)
      expect(event).toMatchObject({ actor_type: 'USER', actor_name: admin.name, from_status: TicketStatus.PROVISION_FAILED, to_status: TicketStatus.PROVISION_FAILED })
      expect(event.detail).toEqual({ reason: REASON, version: before.version, before: { currentRound: 3, roundCredit: 0 }, after: { currentRound: 3, roundCredit: 3 } })
      // 重置不入队，也不新建轮次
      expect(queue.enqueue).not.toHaveBeenCalled()
      expect(await executions(id)).toHaveLength(3)

      const retried = await commands.retry(aEmp1, id, { expectedRound: 3 })
      expect(retried).toMatchObject({ status: TicketStatus.PROVISIONING, currentRound: 4, roundLimit: 6 })
      expect((await executions(id)).map(row => row.round_no)).toEqual([1, 2, 3, 4])
      expect(queue.enqueue).toHaveBeenCalledTimes(1)
    })

    it('拒绝：主管与申请人返回 2004；未用尽或状态不是开通失败返回 2002；旧版本返回 2003；工单不存在返回 2001；工单均不变', async () => {
      const admin = await actorOf(USERS.admin)
      const exhausted = await exhaustedTicket()
      await conn.query('UPDATE res_ticket SET version = 5 WHERE id = ?', [exhausted])
      const notExhausted = await insertTicket(conn, { applicant: USERS.aEmp1, status: TicketStatus.PROVISION_FAILED, currentRound: 2 })
      const provisioned = await insertTicket(conn, { applicant: USERS.aEmp1, status: TicketStatus.PROVISIONED, currentRound: 3 })

      expect(await codeOf(commands.resetRounds(await actorOf(USERS.aMgr), exhausted, { version: 5, reason: REASON }))).toBe(FORBIDDEN)
      expect(await codeOf(commands.resetRounds(await actorOf(USERS.aEmp1), exhausted, { version: 5, reason: REASON }))).toBe(FORBIDDEN)
      expect(await codeOf(commands.resetRounds(admin, notExhausted, { version: 1, reason: REASON }))).toBe(STATE_CONFLICT)
      expect(await codeOf(commands.resetRounds(admin, provisioned, { version: 1, reason: REASON }))).toBe(STATE_CONFLICT)
      expect(await codeOf(commands.resetRounds(admin, exhausted, { version: 4, reason: REASON }))).toBe(VERSION_CONFLICT)
      expect(await codeOf(commands.resetRounds(admin, 999_999, { version: 1, reason: REASON }))).toBe(NOT_FOUND)

      expect(await ticketRow(exhausted)).toMatchObject({ round_credit: 0, version: 5 })
      for (const id of [exhausted, notExhausted, provisioned])
        expect(await resetEvents(id)).toHaveLength(0)
    })

    it('参数校验：原因去除首尾空白后不足 2 个字符、超过 500 个字符或缺少版本号都被拒绝', async () => {
      await expect(pipe.transform({ version: 3, reason: '  好  ' }, body(ResetRoundsDto))).rejects.toThrow()
      await expect(pipe.transform({ version: 3, reason: 'x'.repeat(501) }, body(ResetRoundsDto))).rejects.toThrow()
      await expect(pipe.transform({ version: 3 }, body(ResetRoundsDto))).rejects.toThrow()
      await expect(pipe.transform({ reason: REASON }, body(ResetRoundsDto))).rejects.toThrow()
      expect(await pipe.transform({ version: '3', reason: `  ${REASON}  ` }, body(ResetRoundsDto))).toEqual({ version: 3, reason: REASON })
    })

    it('两个重置请求以同一版本并发（同一管理员账号模拟两人）：恰好一个成功，另一个得到 2003，只留下一条重置事件', async () => {
      const id = await exhaustedTicket()
      const { version } = await ticketRow(id)
      const admin = await actorOf(USERS.admin)
      const holder = await openTestConnection()
      try {
        // 先占住工单行：两个请求都通过资格预检（普通读取不受行锁影响），再一起阻塞在事务内的加锁读取上，
        // 放开后先拿到锁的一方提交，另一方的条件更新因版本已变而影响 0 行
        await holder.query('START TRANSACTION')
        await holder.query('SELECT id FROM res_ticket WHERE id = ? FOR UPDATE', [id])
        const codes = Promise.all([
          codeOf(commands.resetRounds(admin, id, { version, reason: `${REASON}（甲）` })),
          codeOf(commands.resetRounds(admin, id, { version, reason: `${REASON}（乙）` })),
        ])
        await waitForLockWaiters(holder, 2)
        await holder.query('COMMIT')
        expect((await codes).sort((a, b) => a - b)).toEqual([0, VERSION_CONFLICT])
      }
      finally {
        await holder.query('ROLLBACK').catch(() => undefined)
        await holder.end()
      }
      expect(await resetEvents(id)).toHaveLength(1)
      expect(await ticketRow(id)).toMatchObject({ round_credit: 3, version: version + 1 })
    })
  })

  describe('入队失败', () => {
    it('投递服务抛错时同意仍返回成功，轮次保持 QUEUED，并留下一条入队失败事件', async () => {
      queue.enqueue.mockRejectedValueOnce(new Error('connect ECONNREFUSED redis:6379'))
      const id = await insertTicket(conn, { applicant: USERS.aEmp1 })
      const aMgr = await actorOf(USERS.aMgr)

      const view = await commands.approve(aMgr, id, { version: 1 })

      expect(view.status).toBe(TicketStatus.PROVISIONING)
      const [execution] = await executions(id)
      expect(execution.status).toBe(ExecutionStatus.QUEUED)
      expect(await eventTypes(id)).toEqual([
        TicketEventType.APPROVED,
        TicketEventType.EXECUTION_QUEUED,
        TicketEventType.ENQUEUE_FAILED,
      ])
      const [rows] = await conn.query<mysql.RowDataPacket[]>(
        'SELECT actor_type, execution_id, detail FROM res_ticket_event WHERE ticket_id = ? AND event_type = ?',
        [id, TicketEventType.ENQUEUE_FAILED],
      )
      expect(rows[0]).toMatchObject({ actor_type: 'SYSTEM', execution_id: execution.id })
      expect(JSON.stringify(rows[0].detail)).toContain('ECONNREFUSED')
    })

    it('计划 002 AE4：Redis 卡住时真实投递服务在等待上限内放弃，同意仍及时返回成功并留下入队失败事件', async () => {
      const hangingQueue = { getJob: () => new Promise<never>(() => {}), add: () => new Promise<never>(() => {}) }
      const limited = await createTicketTestingModule([
        TicketActorService,
        TicketQueryService,
        TicketEventService,
        TicketCommandService,
        ProvisionQueueService,
        { provide: getQueueToken(PROVISION_QUEUE), useValue: hangingQueue },
      ], { config: { redisOpTimeoutMs: 500 } })
      try {
        const id = await insertTicket(conn, { applicant: USERS.aEmp1 })
        const aMgr = await limited.get(TicketActorService).resolve({ uid: USERS.aMgr.uid })
        const startedAt = Date.now()

        const view = await limited.get(TicketCommandService).approve(aMgr, id, { version: 1 })

        const elapsed = Date.now() - startedAt
        expect(view.status).toBe(TicketStatus.PROVISIONING)
        expect(elapsed).toBeGreaterThanOrEqual(450)
        expect(elapsed).toBeLessThan(500 + 2000)
        const [execution] = await executions(id)
        expect(execution.status).toBe(ExecutionStatus.QUEUED)
        expect(await eventTypes(id)).toEqual([
          TicketEventType.APPROVED,
          TicketEventType.EXECUTION_QUEUED,
          TicketEventType.ENQUEUE_FAILED,
        ])
        const [rows] = await conn.query<mysql.RowDataPacket[]>(
          'SELECT detail FROM res_ticket_event WHERE ticket_id = ? AND event_type = ?',
          [id, TicketEventType.ENQUEUE_FAILED],
        )
        expect(JSON.stringify(rows[0].detail)).toContain('超过等待上限 500ms')
      }
      finally {
        await limited.close()
      }
    })
  })

  describe('DTO 校验', () => {
    it('驳回意见为空、全空白或超过 500 字被拒绝，正常意见被去除首尾空白', async () => {
      await expect(pipe.transform({ version: 1, comment: '' }, body(RejectTicketDto))).rejects.toThrow()
      await expect(pipe.transform({ version: 1, comment: '    ' }, body(RejectTicketDto))).rejects.toThrow()
      await expect(pipe.transform({ version: 1 }, body(RejectTicketDto))).rejects.toThrow()
      await expect(pipe.transform({ version: 1, comment: '驳'.repeat(501) }, body(RejectTicketDto))).rejects.toThrow()
      await expect(pipe.transform({ version: 1, comment: '  预算不足  ' }, body(RejectTicketDto))).resolves.toMatchObject({ comment: '预算不足' })
    })

    it('提交内容越界被拒绝：使用天数超过 90、用途少于 5 字、幂等键不是 UUID', async () => {
      await expect(pipe.transform({ clientRequestId: randomUUID(), ...content(), durationDays: 91 }, body(CreateTicketDto))).rejects.toThrow()
      await expect(pipe.transform({ clientRequestId: randomUUID(), ...content('太短') }, body(CreateTicketDto))).rejects.toThrow()
      await expect(pipe.transform({ clientRequestId: 'not-a-uuid', ...content() }, body(CreateTicketDto))).rejects.toThrow()
    })
  })
})
