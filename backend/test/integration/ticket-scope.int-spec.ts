/**
 * U4：调用者解析、数据范围与查询服务（真实 MySQL，qiyegd_test）。
 */
import { TestingModule } from '@nestjs/testing'
import mysql from 'mysql2/promise'

import { TicketStatus } from '~/modules/resource-ticket/domain/ticket-status'
import { TicketActorService } from '~/modules/resource-ticket/services/ticket-actor.service'
import { TicketQueryService } from '~/modules/resource-ticket/services/ticket-query.service'

import { createTicketTestingModule } from '../support/test-app'
import { openTestConnection, resetTicketTables } from '../support/test-db'
import { insertEvent, insertTicket, USERS } from '../support/ticket-fixtures'

describe('数据范围与查询服务（U4）', () => {
  let moduleRef: TestingModule
  let conn: mysql.Connection
  let actors: TicketActorService
  let queries: TicketQueryService
  const ids: Record<string, number> = {}

  const actorOf = (user: { uid: number }) => actors.resolve({ uid: user.uid })
  const pageAll = { page: 1, pageSize: 100 }
  const idsOf = (items: { id: number }[]) => items.map(item => item.id).sort((a, b) => a - b)

  beforeAll(async () => {
    conn = await openTestConnection()
    moduleRef = await createTicketTestingModule([TicketActorService, TicketQueryService])
    actors = moduleRef.get(TicketActorService)
    queries = moduleRef.get(TicketQueryService)
  })

  beforeEach(async () => {
    await resetTicketTables(conn)
    ids.aEmp1Pending = await insertTicket(conn, { applicant: USERS.aEmp1, purpose: 'A 部门联调环境' })
    ids.aEmp2Provisioned = await insertTicket(conn, { applicant: USERS.aEmp2, status: TicketStatus.PROVISIONED, currentRound: 1 })
    ids.aMgrPending = await insertTicket(conn, { applicant: USERS.aMgr })
    ids.bEmp1Pending = await insertTicket(conn, { applicant: USERS.bEmp1, purpose: 'B 部门压测环境' })
  })

  afterAll(async () => {
    await resetTicketTables(conn)
    await conn.end()
    await moduleRef.close()
  })

  it('covers AE1：A 主管的追踪列表只含 A 部门工单，审批队列只含 A 部门他人的待审批工单', async () => {
    const aMgr = await actorOf(USERS.aMgr)
    const track = await queries.listTrack(aMgr, pageAll)
    expect(idsOf(track.items)).toEqual([ids.aEmp1Pending, ids.aEmp2Provisioned, ids.aMgrPending].sort((a, b) => a - b))

    const approvals = await queries.listApprovals(aMgr, pageAll)
    expect(idsOf(approvals.items)).toEqual([ids.aEmp1Pending])
  })

  it('covers AE11：主管本人提交的待审批工单不出现在其审批队列中', async () => {
    const aMgr = await actorOf(USERS.aMgr)
    const approvals = await queries.listApprovals(aMgr, pageAll)
    expect(approvals.items.map(item => item.id)).not.toContain(ids.aMgrPending)
  })

  it('员工的“我的申请”只含本人工单；审计员的追踪列表含两个部门的全部工单', async () => {
    const bEmp1 = await actorOf(USERS.bEmp1)
    expect(idsOf((await queries.listMine(bEmp1, pageAll)).items)).toEqual([ids.bEmp1Pending])

    const auditor = await actorOf(USERS.auditor)
    expect((await queries.listTrack(auditor, pageAll)).items).toHaveLength(4)
  })

  it('covers AE1：范围外的详情一律返回 2001（他部门主管、同部门其他员工）', async () => {
    const aMgr = await actorOf(USERS.aMgr)
    await expect(queries.getDetail(aMgr, ids.bEmp1Pending)).rejects.toMatchObject({ response: { code: '2001' } })

    const aEmp2 = await actorOf(USERS.aEmp2)
    await expect(queries.getDetail(aEmp2, ids.aEmp1Pending)).rejects.toMatchObject({ response: { code: '2001' } })

    await expect(queries.getDetail(aMgr, 999999)).rejects.toMatchObject({ response: { code: '2001' } })
  })

  it('部门快照：员工提交后调到 B 部门，A 主管仍可见、B 主管不可见', async () => {
    await conn.query('UPDATE sys_user SET dept_id = 102 WHERE id = ?', [USERS.aEmp1.uid])
    try {
      const aMgr = await actorOf(USERS.aMgr)
      const bMgr = await actorOf(USERS.bMgr)
      expect((await queries.getDetail(aMgr, ids.aEmp1Pending)).ticket.id).toBe(ids.aEmp1Pending)
      await expect(queries.getDetail(bMgr, ids.aEmp1Pending)).rejects.toMatchObject({ response: { code: '2001' } })
      // 申请人调岗后仍能看到自己的单
      const movedEmployee = await actorOf(USERS.aEmp1)
      expect((await queries.getDetail(movedEmployee, ids.aEmp1Pending)).ticket.id).toBe(ids.aEmp1Pending)
    }
    finally {
      await conn.query('UPDATE sys_user SET dept_id = 101 WHERE id = ?', [USERS.aEmp1.uid])
    }
  })

  it('无部门的主管：范围失败关闭——追踪列表与导出只含本人工单，审批队列为空，他人工单详情 2001', async () => {
    await conn.query('UPDATE sys_user SET dept_id = NULL WHERE id = ?', [USERS.aMgr.uid])
    try {
      const noDeptMgr = await actorOf(USERS.aMgr)
      expect(noDeptMgr.deptId).toBeNull()
      expect(noDeptMgr.roles).toContain('res_manager')

      expect(idsOf((await queries.listTrack(noDeptMgr, pageAll)).items)).toEqual([ids.aMgrPending])
      expect(idsOf((await queries.findExportRows(noDeptMgr, {}, 100)).rows)).toEqual([ids.aMgrPending])
      expect((await queries.listApprovals(noDeptMgr, pageAll)).items).toHaveLength(0)
      for (const id of [ids.aEmp1Pending, ids.bEmp1Pending])
        await expect(queries.getDetail(noDeptMgr, id)).rejects.toMatchObject({ response: { code: '2001' } })
    }
    finally {
      await conn.query('UPDATE sys_user SET dept_id = ? WHERE id = ?', [USERS.aMgr.deptId, USERS.aMgr.uid])
    }
  })

  it('角色实时生效：撤销 A 主管的 res_manager 后，同一用户再次查询范围立刻退化为本人', async () => {
    await conn.query('DELETE FROM sys_user_roles WHERE user_id = ? AND role_id = 101', [USERS.aMgr.uid])
    try {
      const demoted = await actorOf(USERS.aMgr)
      expect(demoted.roles).not.toContain('res_manager')
      expect(idsOf((await queries.listTrack(demoted, pageAll)).items)).toEqual([ids.aMgrPending])
      expect((await queries.listApprovals(demoted, pageAll)).items).toHaveLength(0)
    }
    finally {
      await conn.query('INSERT IGNORE INTO sys_user_roles (user_id, role_id) VALUES (?, 101)', [USERS.aMgr.uid])
    }
  })

  it('详情中的事件严格按 id 升序，子资源只在工单可见时返回', async () => {
    const first = await insertEvent(conn, ids.aEmp1Pending, 'SUBMITTED')
    const second = await insertEvent(conn, ids.aEmp1Pending, 'UPDATED')
    const aEmp1 = await actorOf(USERS.aEmp1)
    const detail = await queries.getDetail(aEmp1, ids.aEmp1Pending)
    expect(detail.events.map(event => event.id)).toEqual([first, second])
    expect(detail.approval).toBeNull()
    expect(detail.executions).toEqual([])
    expect(detail.ticket.allowedActions).toEqual(['EDIT', 'WITHDRAW'])
  })

  it('筛选：状态与申请人模糊匹配生效；主管传入其他部门 id 被忽略', async () => {
    const auditor = await actorOf(USERS.auditor)
    const provisioned = await queries.listTrack(auditor, { ...pageAll, status: TicketStatus.PROVISIONED })
    expect(idsOf(provisioned.items)).toEqual([ids.aEmp2Provisioned])
    const byName = await queries.listTrack(auditor, { ...pageAll, applicant: '赵' })
    expect(idsOf(byName.items)).toEqual([ids.bEmp1Pending])
    const byDept = await queries.listTrack(auditor, { ...pageAll, deptId: 102 })
    expect(idsOf(byDept.items)).toEqual([ids.bEmp1Pending])

    const aMgr = await actorOf(USERS.aMgr)
    const ignored = await queries.listTrack(aMgr, { ...pageAll, deptId: 102 })
    expect(ignored.items.map(item => item.id)).not.toContain(ids.bEmp1Pending)
    expect(ignored.items).toHaveLength(3)
  })

  it('非主管（审计员、管理员）的审批队列为空', async () => {
    expect((await queries.listApprovals(await actorOf(USERS.auditor), pageAll)).items).toHaveLength(0)
    expect((await queries.listApprovals(await actorOf(USERS.admin), pageAll)).items).toHaveLength(0)
  })

  it('列表行附带服务端计算的允许操作', async () => {
    const aMgr = await actorOf(USERS.aMgr)
    const approvals = await queries.listApprovals(aMgr, pageAll)
    expect(approvals.items[0].allowedActions).toEqual(['APPROVE', 'REJECT'])
    expect(approvals.meta.totalItems).toBe(1)
  })
})
