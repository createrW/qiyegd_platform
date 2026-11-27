/**
 * 验收 AE2 / AE3 / AE4 / AE11：HTTP 层的重复提交、并发审批、版本冲突与禁止自审。
 */
import { randomUUID } from 'node:crypto'

import mysql from 'mysql2/promise'

import { ApiClient, closeApiClients, ticketBody, waitForTicket } from '../support/api-client'
import { countRows, mockCounts, openProvisionQueue, openStackDb, setMockMode } from '../support/mock-mode'

describe('验收：幂等与并发（AE2 / AE3 / AE4 / AE11）', () => {
  let employee: ApiClient
  let manager: ApiClient
  let admin: ApiClient
  let db: mysql.Connection
  const queue = openProvisionQueue()

  beforeAll(async () => {
    ;[employee, manager, admin] = await Promise.all([
      ApiClient.login('a_emp1'),
      ApiClient.login('a_mgr'),
      ApiClient.login('admin', 'a123456'),
    ])
    await setMockMode(admin, 'success')
    db = await openStackDb()
  })

  afterAll(async () => {
    await queue.close()
    await db.end()
    await closeApiClients()
  })

  it('covers AE2：同一幂等键并发 20 次提交只生成 1 张工单与 1 条提交事件；同键不同内容返回 2007', async () => {
    const body = ticketBody('验收幂等：并发提交')
    const results = await Promise.all(Array.from({ length: 20 }, () => employee.post('/res/tickets', body)))

    expect(results.map(result => result.code)).toEqual(Array.from({ length: 20 }, () => 200))
    const ids = [...new Set(results.map(result => result.data.ticket.id))]
    expect(ids).toHaveLength(1)
    expect(results.filter(result => !result.data.replayed)).toHaveLength(1)
    const [rows] = await db.query<mysql.RowDataPacket[]>('SELECT COUNT(*) AS n FROM res_ticket WHERE client_request_id = ?', [body.clientRequestId])
    expect(Number(rows[0].n)).toBe(1)
    const [events] = await db.query<mysql.RowDataPacket[]>('SELECT event_type FROM res_ticket_event WHERE ticket_id = ?', [ids[0]])
    expect(events.map(event => event.event_type)).toEqual(['SUBMITTED'])

    const conflict = await employee.post('/res/tickets', { ...body, purpose: '同一个提交编号换了内容' })
    expect(conflict.code).toBe(2007)
  })

  it('covers AE3：并发 10 次同意夹杂 2 次驳回只有 1 次生效，审批 1 条、执行轮次与 job 至多 1 个，最终只开通 1 台', async () => {
    const ticket = (await employee.post('/res/tickets', ticketBody('验收并发：审批'))).data.ticket
    const calls = [
      ...Array.from({ length: 10 }, () => () => manager.post(`/res/tickets/${ticket.id}/approve`, { version: ticket.version })),
      () => manager.post(`/res/tickets/${ticket.id}/reject`, { version: ticket.version, comment: '并发驳回一' }),
      () => manager.post(`/res/tickets/${ticket.id}/reject`, { version: ticket.version, comment: '并发驳回二' }),
    ]
    const codes = (await Promise.all(calls.map(run => run()))).map(result => result.code)

    expect(codes.filter(code => code === 200)).toHaveLength(1)
    expect(codes.filter(code => code !== 200).every(code => code === 2002)).toBe(true)
    expect(await countRows(db, 'res_ticket_approval', ticket.id)).toBe(1)

    const detail = await waitForTicket(employee, ticket.id, ['PROVISIONED', 'REJECTED', 'PROVISION_FAILED'], 30_000)
    if (detail.ticket.status === 'REJECTED') {
      expect(detail.executions).toHaveLength(0)
      return
    }
    expect(detail.ticket.status).toBe('PROVISIONED')
    expect(detail.executions).toHaveLength(1)
    const job = await queue.getJob(`exec-${detail.executions[0].id}`)
    expect(job === null || (await job.getState()) === 'completed').toBe(true)
    expect((await mockCounts(db, ticket.id)).instances).toBe(1)
  })

  it('covers AE4：主管携带过期版本同意返回 2003，携带最新版本才能同意', async () => {
    const ticket = (await employee.post('/res/tickets', ticketBody('验收版本：修改前'))).data.ticket
    const edited = await employee.put(`/res/tickets/${ticket.id}`, { spec: 'medium', osImage: 'rocky-9', durationDays: 14, purpose: '验收版本：修改后', version: ticket.version })
    expect(edited.code).toBe(200)
    expect(edited.data.version).toBe(ticket.version + 1)

    expect((await manager.post(`/res/tickets/${ticket.id}/approve`, { version: ticket.version })).code).toBe(2003)
    const approved = await manager.post(`/res/tickets/${ticket.id}/approve`, { version: edited.data.version })
    expect(approved.code).toBe(200)
    await waitForTicket(employee, ticket.id, ['PROVISIONED'], 30_000)
  })

  it('covers AE11：主管同意本人提交的工单返回 2005，工单保持待审批', async () => {
    const own = (await manager.post('/res/tickets', { ...ticketBody('验收自审：主管本人申请'), clientRequestId: randomUUID() })).data.ticket
    const result = await manager.post(`/res/tickets/${own.id}/approve`, { version: own.version })
    expect(result.code).toBe(2005)
    const queue = await manager.get('/res/tickets/approvals?page=1&pageSize=100')
    expect(queue.data.items.map((item: any) => item.id)).not.toContain(own.id)
    expect((await manager.get(`/res/tickets/${own.id}`)).data.ticket.status).toBe('PENDING_APPROVAL')
  })
})
