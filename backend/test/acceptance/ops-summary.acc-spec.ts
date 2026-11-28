/**
 * 验收（计划 003 AE10）：运行中的 api 与 worker 上的运维概览——真实的鉴权守卫、权限码与 worker 快照。
 */
import { ApiClient, closeApiClients } from '../support/api-client'

const NO_PERMISSION = 1102
const ACTION_FORBIDDEN = 2004

describe('验收：运维概览（计划 003 AE10）', () => {
  afterAll(async () => {
    await closeApiClients()
  })

  it('管理员与审计员可用，响应含 worker 快照与队列深度、只有计数与编号；主管返回 2004；员工被权限码拦截（1102）', async () => {
    const [admin, auditor, manager, employee] = await Promise.all([
      ApiClient.login('admin', 'a123456'),
      ApiClient.login('auditor'),
      ApiClient.login('a_mgr'),
      ApiClient.login('a_emp1'),
    ])

    const summary = await admin.get('/res/ops/summary')
    expect(summary.code).toBe(200)
    expect(summary.data).toMatchObject({
      redisAvailable: true,
      expiry: { warningDays: 3 },
      executions: { failedRecently: { windowMinutes: 15 } },
    })
    // 运行中的 worker 每 5 秒写一次快照：至少一个在线、带队列深度与对账统计
    expect(summary.data.workers.online).toBeGreaterThanOrEqual(1)
    expect(summary.data.workers.snapshots.length).toBeGreaterThanOrEqual(1)
    expect(summary.data.workers.queueDepth).toEqual({
      waiting: expect.any(Number),
      active: expect.any(Number),
      delayed: expect.any(Number),
      failed: expect.any(Number),
    })
    expect(Object.keys(summary.data).sort()).toEqual(['approval', 'executions', 'expiry', 'generatedAt', 'redisAvailable', 'tickets', 'workers'])
    for (const field of ['applicantName', 'purpose', 'lastErrorMessage', 'errorMessage'])
      expect(JSON.stringify(summary.data)).not.toContain(`"${field}"`)

    expect((await auditor.get('/res/ops/summary')).code).toBe(200)
    expect((await manager.get('/res/ops/summary')).code).toBe(ACTION_FORBIDDEN)
    expect((await employee.get('/res/ops/summary')).code).toBe(NO_PERMISSION)
  })
})
