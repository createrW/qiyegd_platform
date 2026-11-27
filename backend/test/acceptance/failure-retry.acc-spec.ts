/**
 * 验收 AE6 / AE7：失败定位与重试、重试并发与上限（真实 worker，指数退避 3s / 9s）。
 */
import mysql from 'mysql2/promise'

import { ApiClient, closeApiClients, ticketBody, waitForTicket } from '../support/api-client'
import { mockCounts, openStackDb, setMockMode } from '../support/mock-mode'

/** 一轮 3 次尝试约 12 秒（退避 3s + 9s），留足余量 */
const ROUND_TIMEOUT_MS = 45_000

describe('验收：失败定位、重试与上限（AE6 / AE7）', () => {
  let employee: ApiClient
  let manager: ApiClient
  let admin: ApiClient
  let db: mysql.Connection

  const roundFailed = (round: number) => (detail: any) =>
    detail.ticket.status === 'PROVISION_FAILED' && detail.ticket.currentRound === round

  async function approvedUnderFailMode(purpose: string) {
    await setMockMode(admin, 'fail')
    const ticket = (await employee.post('/res/tickets', ticketBody(purpose))).data.ticket
    expect((await manager.post(`/res/tickets/${ticket.id}/approve`, { version: ticket.version })).code).toBe(200)
    return ticket
  }

  beforeAll(async () => {
    ;[employee, manager, admin] = await Promise.all([
      ApiClient.login('a_emp1'),
      ApiClient.login('a_mgr'),
      ApiClient.login('admin', 'a123456'),
    ])
    db = await openStackDb()
  })

  afterAll(async () => {
    await setMockMode(admin, 'success')
    await db.end()
    await closeApiClients()
  })

  it('covers AE6：第 1 轮 3 次尝试均失败且原因可见；切换 success 后申请人重试，第 2 轮成功，时间线展示两轮', async () => {
    const ticket = await approvedUnderFailMode('验收失败重试：AE6')

    const failed = await waitForTicket(employee, ticket.id, roundFailed(1), ROUND_TIMEOUT_MS)
    expect(failed.ticket).toMatchObject({ lastErrorCode: 'PROVIDER_UNAVAILABLE', allowedActions: ['RETRY'] })
    expect(failed.ticket.lastErrorMessage).toContain('503')
    const round1 = failed.executions[0]
    expect(round1).toMatchObject({ roundNo: 1, status: 'FAILED', failedAttempts: 3, lastErrorCode: 'PROVIDER_UNAVAILABLE' })
    expect(round1.attempts.map((attempt: any) => [attempt.attemptNo, attempt.status, attempt.errorCode])).toEqual([
      [1, 'FAILED', 'PROVIDER_UNAVAILABLE'],
      [2, 'FAILED', 'PROVIDER_UNAVAILABLE'],
      [3, 'FAILED', 'PROVIDER_UNAVAILABLE'],
    ])

    await setMockMode(admin, 'success')
    const retried = await employee.post(`/res/tickets/${ticket.id}/retry`, { expectedRound: 1 })
    expect(retried.code).toBe(200)
    expect(retried.data).toMatchObject({ status: 'PROVISIONING', currentRound: 2 })

    const done = await waitForTicket(employee, ticket.id, ['PROVISIONED'], 30_000)
    expect(done.executions.map((round: any) => [round.roundNo, round.status])).toEqual([[1, 'FAILED'], [2, 'SUCCEEDED']])
    const types = done.events.map((event: any) => event.eventType)
    expect(types.filter((type: string) => type === 'ATTEMPT_FAILED')).toHaveLength(3)
    expect(types.indexOf('EXECUTION_FAILED')).toBeLessThan(types.indexOf('RETRY_REQUESTED'))
    expect(types.at(-1)).toBe('PROVISIONED')
    expect((await mockCounts(db, ticket.id)).instances).toBe(1)
  }, 120_000)

  it('covers AE7：并发 5 次重试只产生 1 个新轮次；第 3 轮失败后重试入口消失且接口返回 2006', async () => {
    const ticket = await approvedUnderFailMode('验收失败重试：AE7')
    await waitForTicket(employee, ticket.id, roundFailed(1), ROUND_TIMEOUT_MS)

    const concurrent = await Promise.all(Array.from({ length: 5 }, () => employee.post(`/res/tickets/${ticket.id}/retry`, { expectedRound: 1 })))
    const codes = concurrent.map(result => result.code)
    expect(codes.filter(code => code === 200)).toHaveLength(1)
    expect(codes.filter(code => code !== 200).every(code => code === 2002 || code === 2003)).toBe(true)
    const [rounds] = await db.query<mysql.RowDataPacket[]>('SELECT round_no FROM res_ticket_execution WHERE ticket_id = ? ORDER BY round_no', [ticket.id])
    expect(rounds.map(row => row.round_no)).toEqual([1, 2])

    await waitForTicket(employee, ticket.id, roundFailed(2), ROUND_TIMEOUT_MS)
    expect((await employee.post(`/res/tickets/${ticket.id}/retry`, { expectedRound: 2 })).code).toBe(200)
    const last = await waitForTicket(employee, ticket.id, roundFailed(3), ROUND_TIMEOUT_MS)

    expect(last.ticket).toMatchObject({ currentRound: 3, maxRounds: 3, terminal: true })
    expect(last.ticket.allowedActions).not.toContain('RETRY')
    expect((await employee.post(`/res/tickets/${ticket.id}/retry`, { expectedRound: 3 })).code).toBe(2006)
    expect(last.executions.map((round: any) => round.status)).toEqual(['FAILED', 'FAILED', 'FAILED'])
  }, 180_000)
})
