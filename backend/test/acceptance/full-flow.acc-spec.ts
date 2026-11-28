/**
 * 验收 AE13：全链路（运行中的 api + worker + 模拟云，真实 HTTP）。
 */
import mysql from 'mysql2/promise'

import { ApiClient, closeApiClients, ticketBody, waitForTicket } from '../support/api-client'
import { mockCounts, openStackDb, setMockMode } from '../support/mock-mode'

describe('验收：全链路（AE13）', () => {
  let employee: ApiClient
  let manager: ApiClient
  let auditor: ApiClient
  let admin: ApiClient
  let db: mysql.Connection

  beforeAll(async () => {
    ;[employee, manager, auditor, admin] = await Promise.all([
      ApiClient.login('a_emp1'),
      ApiClient.login('a_mgr'),
      ApiClient.login('auditor'),
      ApiClient.login('admin', 'a123456'),
    ])
    await setMockMode(admin, 'success')
    db = await openStackDb()
  })

  afterAll(async () => {
    await db.end()
    await closeApiClients()
  })

  it('员工提交 → 主管在审批队列看到并同意 → worker 开通 → 员工看到实例信息，审计员可追踪', async () => {
    const meta = await employee.get('/res/tickets/meta')
    // 计划 003 KTD6：到期提醒天数由后端配置经 /meta 下发，缺省 3
    expect(meta.data).toMatchObject({ canSubmit: true, scope: 'SELF', expiryWarningDays: 3 })
    expect(meta.data.worker.online).toBe(true)

    const submitted = await employee.post('/res/tickets', ticketBody('验收全链路：联调环境'))
    expect(submitted.code).toBe(200)
    const { id, version } = submitted.data.ticket
    expect(submitted.data.ticket).toMatchObject({ status: 'PENDING_APPROVAL', applicantName: '张三', allowedActions: ['EDIT', 'WITHDRAW'] })

    const queue = await manager.get('/res/tickets/approvals?page=1&pageSize=100')
    const row = queue.data.items.find((item: any) => item.id === id)
    expect(row).toMatchObject({ status: 'PENDING_APPROVAL', allowedActions: ['APPROVE', 'REJECT'] })

    const approved = await manager.post(`/res/tickets/${id}/approve`, { version, comment: '同意，按需使用' })
    expect(approved.code).toBe(200)
    expect(approved.data.status).toBe('PROVISIONING')

    const detail = await waitForTicket(employee, id, ['PROVISIONED', 'PROVISION_FAILED'], 30_000)
    expect(detail.ticket.status).toBe('PROVISIONED')
    expect(detail.ticket.instanceId).toMatch(/^i-[0-9a-f]{16}$/)
    expect(detail.ticket.instanceIp).toMatch(/^10\./)
    // 计划 003 KTD6（covers AE5）：到期时间 = 完成时间 + 申请天数（ticketBody 申请 7 天）
    expect(Date.parse(detail.ticket.expiresAt) - Date.parse(detail.ticket.finishedAt)).toBe(7 * 86_400_000)
    expect(detail.approval).toMatchObject({ decision: 'APPROVED', approverName: '王经理', comment: '同意，按需使用' })
    expect(detail.executions).toHaveLength(1)
    expect(detail.executions[0]).toMatchObject({ roundNo: 1, status: 'SUCCEEDED', failedAttempts: 0 })
    expect(detail.executions[0].attempts.map((attempt: any) => attempt.status)).toEqual(['SUCCEEDED'])
    expect(detail.events.map((event: any) => event.eventType)).toEqual([
      'SUBMITTED',
      'APPROVED',
      'EXECUTION_QUEUED',
      'ATTEMPT_STARTED',
      'ATTEMPT_SUCCEEDED',
      'PROVISIONED',
    ])

    const mine = await employee.get('/res/tickets/mine?page=1&pageSize=100')
    expect(mine.data.items.find((item: any) => item.id === id)).toMatchObject({ status: 'PROVISIONED', terminal: true })
    const track = await auditor.get('/res/tickets?page=1&pageSize=100')
    expect(track.data.items.map((item: any) => item.id)).toContain(id)

    expect(await mockCounts(db, id)).toEqual({ instances: 1, outcomes: ['CREATED'] })
  })
})
