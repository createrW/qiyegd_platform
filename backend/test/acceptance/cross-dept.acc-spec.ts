/**
 * 验收 AE1 / AE12：跨部门越权矩阵与审计员只读（真实 HTTP）。
 */
import mysql from 'mysql2/promise'

import { ApiClient, closeApiClients, parseCsvRows, ticketBody, waitForTicket } from '../support/api-client'
import { countRows, openStackDb, setMockMode } from '../support/mock-mode'

const NO_PERMISSION = 1102

describe('验收：跨部门越权与审计员只读（AE1 / AE12）', () => {
  let aManager: ApiClient
  let bEmployee: ApiClient
  let bManager: ApiClient
  let auditor: ApiClient
  let admin: ApiClient
  let db: mysql.Connection

  async function ticketState(id: number) {
    const [rows] = await db.query<mysql.RowDataPacket[]>('SELECT status, version, current_round FROM res_ticket WHERE id = ?', [id])
    return { ...rows[0], events: await countRows(db, 'res_ticket_event', id), approvals: await countRows(db, 'res_ticket_approval', id) }
  }

  beforeAll(async () => {
    ;[aManager, bEmployee, bManager, auditor, admin] = await Promise.all([
      ApiClient.login('a_mgr'),
      ApiClient.login('b_emp1'),
      ApiClient.login('b_mgr'),
      ApiClient.login('auditor'),
      ApiClient.login('admin', 'a123456'),
    ])
    db = await openStackDb()
  })

  afterAll(async () => {
    await setMockMode(admin, 'success')
    await db.end()
    await closeApiClients()
  })

  it('covers AE1：A 主管对 B 部门工单的 8 个入口全部拒绝或不含，B 工单无变化；同样请求由 B 主管发出则成功', async () => {
    // 一张待审批、一张开通失败的 B 部门工单
    const pending = (await bEmployee.post('/res/tickets', ticketBody('验收越权：B 部门待审批'))).data.ticket
    const rejectTarget = (await bEmployee.post('/res/tickets', ticketBody('验收越权：B 部门待驳回'))).data.ticket
    await setMockMode(admin, 'fail')
    const failedSeed = (await bEmployee.post('/res/tickets', ticketBody('验收越权：B 部门开通失败'))).data.ticket
    expect((await bManager.post(`/res/tickets/${failedSeed.id}/approve`, { version: failedSeed.version })).code).toBe(200)
    const failed = (await waitForTicket(bManager, failedSeed.id, ['PROVISION_FAILED'], 40_000)).ticket
    await setMockMode(admin, 'success')

    const before = { pending: await ticketState(pending.id), failed: await ticketState(failed.id) }

    // 1 列表（追踪与审批队列）不含
    const track = await aManager.get('/res/tickets?page=1&pageSize=100')
    const approvals = await aManager.get('/res/tickets/approvals?page=1&pageSize=100')
    for (const list of [track, approvals]) {
      const ids = list.data.items.map((item: any) => item.id)
      expect(ids).not.toContain(pending.id)
      expect(ids).not.toContain(failed.id)
    }
    // 2 详情 3 编辑 4 撤回 5 同意 6 驳回 7 重试：2001（编辑/撤回为申请人操作，越权一律按不可见处理）
    const denied = [
      await aManager.get(`/res/tickets/${pending.id}`),
      await aManager.put(`/res/tickets/${pending.id}`, { spec: 'small', osImage: 'debian-12', durationDays: 7, purpose: '越权修改内容', version: pending.version }),
      await aManager.post(`/res/tickets/${pending.id}/withdraw`, { version: pending.version }),
      await aManager.post(`/res/tickets/${pending.id}/approve`, { version: pending.version }),
      await aManager.post(`/res/tickets/${pending.id}/reject`, { version: pending.version, comment: '越权驳回' }),
      await aManager.post(`/res/tickets/${failed.id}/retry`, { expectedRound: failed.currentRound }),
    ]
    expect(denied.map(result => result.code)).toEqual([2001, 2001, 2001, 2001, 2001, 2001])
    // 8 导出不含
    const exported = await aManager.download('/res/tickets/export')
    expect(exported.contentType).toContain('text/csv')
    const exportedIds = parseCsvRows(exported.text).map(row => Number(row[0]))
    expect(exportedIds).not.toContain(pending.id)
    expect(exportedIds).not.toContain(failed.id)

    expect(await ticketState(pending.id)).toEqual(before.pending)
    expect(await ticketState(failed.id)).toEqual(before.failed)

    // 同样的入口由 B 主管发出：可见、可导出、可同意、可驳回、可重试
    expect((await bManager.get('/res/tickets?page=1&pageSize=100')).data.items.map((item: any) => item.id)).toContain(pending.id)
    expect((await bManager.get(`/res/tickets/${pending.id}`)).code).toBe(200)
    expect(parseCsvRows((await bManager.download('/res/tickets/export')).text).map(row => Number(row[0]))).toContain(pending.id)
    expect((await bManager.post(`/res/tickets/${pending.id}/approve`, { version: pending.version })).code).toBe(200)
    expect((await bManager.post(`/res/tickets/${rejectTarget.id}/reject`, { version: rejectTarget.version, comment: '验收：B 主管驳回' })).code).toBe(200)
    expect((await bManager.post(`/res/tickets/${failed.id}/retry`, { expectedRound: failed.currentRound })).code).toBe(200)
    await waitForTicket(bManager, failed.id, ['PROVISIONED'], 30_000)
  })

  it('covers AE12：审计员的写操作全部被拒且状态不变，导出成功并留下导出日志', async () => {
    const target = (await bEmployee.post('/res/tickets', ticketBody('验收审计：只读检查'))).data.ticket
    const before = await ticketState(target.id)

    const writes = [
      await auditor.post('/res/tickets', ticketBody('审计员不应能提交')),
      await auditor.put(`/res/tickets/${target.id}`, { spec: 'small', osImage: 'debian-12', durationDays: 7, purpose: '审计员修改', version: target.version }),
      await auditor.post(`/res/tickets/${target.id}/withdraw`, { version: target.version }),
      await auditor.post(`/res/tickets/${target.id}/approve`, { version: target.version }),
      await auditor.post(`/res/tickets/${target.id}/reject`, { version: target.version, comment: '审计员驳回' }),
      await auditor.post(`/res/tickets/${target.id}/retry`, { expectedRound: 1 }),
    ]
    for (const result of writes)
      expect([NO_PERMISSION, 2004]).toContain(result.code)
    expect(await ticketState(target.id)).toEqual(before)

    const exported = await auditor.download(`/res/tickets/export?status=PENDING_APPROVAL`)
    expect(exported.http).toBe(200)
    expect(exported.contentType).toContain('text/csv')
    const rows = parseCsvRows(exported.text)
    expect(rows.map(row => Number(row[0]))).toContain(target.id)

    const logs = await auditor.get('/res/tickets/export-logs?page=1&pageSize=5')
    expect(logs.code).toBe(200)
    expect(logs.data.items[0]).toMatchObject({ userName: '孙审计', scope: 'ALL', rowCount: rows.length, filters: { status: 'PENDING_APPROVAL' } })
  }, 120_000)
})
