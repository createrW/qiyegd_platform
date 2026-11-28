/**
 * 验收（计划 003 U13）：按越权表（test/support/route-table.ts）对运行中的 api 逐条请求——
 * 每条路由 × 匿名、员工、主管、审计员、管理员，带 :id 的工单路由另加 B 部门主管访问 A 部门工单。
 * 工单夹具直接写入运行栈数据库（申请人 a_emp1），每个用例用一张新工单，会改状态的请求互不影响。
 */
import mysql from 'mysql2/promise'

import { ExecutionStatus, TicketStatus } from '~/modules/resource-ticket/domain/ticket-status'

import { API_BASE, ApiClient, closeApiClients, ticketBody } from '../support/api-client'
import { openStackDb } from '../support/mock-mode'
import { Fixture, Outcome, Role, ROLES, ROUTE_TABLE, RouteSpec } from '../support/route-table'
import { insertExecution, insertTicket, USERS } from '../support/ticket-fixtures'

interface TicketFixtureRef {
  id: number
  version: number
  currentRound: number
}

interface RawResponse {
  http: number
  code: number | null
  contentType: string
  body: unknown
}

const BUSINESS_CODES: Partial<Record<Outcome, number>> = { 'no-permission': 1102, 'forbidden': 2004, 'not-found': 2001 }

type Actor = Exclude<Role, 'anonymous'> | 'crossDept'

describe('验收：按路由的越权矩阵（计划 003 U13）', () => {
  let db: mysql.Connection
  const clients = {} as Record<Actor, ApiClient>

  beforeAll(async () => {
    db = await openStackDb()
    const [employee, manager, auditor, admin, crossDept] = await Promise.all([
      ApiClient.login('a_emp1'),
      ApiClient.login('a_mgr'),
      ApiClient.login('auditor'),
      ApiClient.login('admin', 'a123456'),
      ApiClient.login('b_mgr'),
    ])
    Object.assign(clients, { employee, manager, auditor, admin, crossDept })
  })

  afterAll(async () => {
    await db.end()
    await closeApiClients()
  })

  async function failedTicket(rounds: number): Promise<TicketFixtureRef> {
    const id = await insertTicket(db, { applicant: USERS.aEmp1, status: TicketStatus.PROVISION_FAILED, currentRound: rounds, purpose: '越权矩阵：开通失败' })
    for (let roundNo = 1; roundNo <= rounds; roundNo++)
      await insertExecution(db, { ticketId: id, roundNo, status: ExecutionStatus.FAILED, failedAttempts: 3 })
    return { id, version: 1, currentRound: rounds }
  }

  async function fixture(kind: Fixture): Promise<TicketFixtureRef | null> {
    switch (kind) {
      case 'pending':
        return { id: await insertTicket(db, { applicant: USERS.aEmp1, purpose: '越权矩阵：待审批' }), version: 1, currentRound: 0 }
      case 'failed':
        return failedTicket(1)
      case 'exhausted':
        return failedTicket(3)
      default:
        return null
    }
  }

  function bodyFor(route: RouteSpec, ticket: TicketFixtureRef | null): unknown {
    switch (route.key) {
      case 'submit':
        return ticketBody('越权矩阵：提交')
      case 'edit':
        return { spec: 'small', osImage: 'debian-12', durationDays: 7, purpose: '越权矩阵：修改', version: ticket!.version }
      case 'withdraw':
      case 'approve':
        return { version: ticket!.version }
      case 'reject':
        return { version: ticket!.version, comment: '越权矩阵：驳回' }
      case 'retry':
        return { expectedRound: ticket!.currentRound }
      case 'reset-rounds':
        return { version: ticket!.version, reason: '越权矩阵：重置轮次' }
      case 'mock-cloud-instances':
        return { idempotencyKey: `authz-matrix-${Date.now()}`, spec: 'small', osImage: 'debian-12' }
      default:
        return undefined
    }
  }

  /** 直接发请求：匿名时不带任何凭据；角色只带自己的 JWT（模拟云不带专用令牌） */
  async function send(route: RouteSpec, actor: Actor | null, ticket: TicketFixtureRef | null): Promise<RawResponse> {
    const headers: Record<string, string> = {}
    if (actor)
      headers.authorization = `Bearer ${clients[actor].sessionToken()}`
    const body = route.method === 'GET' ? undefined : bodyFor(route, ticket)
    if (body !== undefined)
      headers['content-type'] = 'application/json'
    const response = await fetch(`${API_BASE}/${route.path.replace(':id', String(ticket?.id ?? 0))}`, {
      method: route.method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    let parsed: any = null
    try {
      parsed = JSON.parse(text)
    }
    catch {
      parsed = null
    }
    return { http: response.status, code: typeof parsed?.code === 'number' ? parsed.code : null, contentType: response.headers.get('content-type') ?? '', body: parsed ?? text }
  }

  function assertOutcome(label: string, route: RouteSpec, expected: Outcome, response: RawResponse): void {
    const summary = { label, http: response.http, code: response.code }
    switch (expected) {
      case 'ok':
        expect({ label, success: response.http >= 200 && response.http < 300 }).toEqual({ label, success: true })
        if (route.key === 'export')
          expect({ label, contentType: response.contentType }).toEqual({ label, contentType: expect.stringContaining('text/csv') })
        else if (route.source === 'middleware')
          expect({ label, body: response.body }).toEqual({ label, body: expect.objectContaining({ status: 'ok' }) })
        else
          expect(summary).toEqual({ ...summary, code: 200 })
        return
      case 'unauthenticated':
        expect(summary).toEqual({ ...summary, http: 401 })
        return
      default:
        expect(summary).toEqual({ ...summary, code: BUSINESS_CODES[expected] })
    }
  }

  for (const route of ROUTE_TABLE) {
    describe(`${route.method} /api/${route.path}`, () => {
      for (const role of ROLES) {
        it(`${role} → ${route.expect[role]}`, async () => {
          const ticket = await fixture(route.fixture)
          const response = await send(route, role === 'anonymous' ? null : role, ticket)
          assertOutcome(`${route.key} × ${role}`, route, route.expect[role], response)
        })
      }
      if (route.crossDept) {
        it(`B 部门主管访问 A 部门工单 → ${route.crossDept}`, async () => {
          const ticket = await fixture(route.fixture)
          const response = await send(route, 'crossDept', ticket)
          assertOutcome(`${route.key} × 跨部门主管`, route, route.crossDept!, response)
        })
      }
    })
  }

  it('分页参数 page=0、pageSize=0 按上游行为回退为默认值：第 1 页、每页 10 条', async () => {
    const result = await clients.employee.get('/res/tickets/mine?page=0&pageSize=0')
    expect(result.code).toBe(200)
    expect(result.data.meta).toMatchObject({ currentPage: 1, itemsPerPage: 10 })
  })
})
