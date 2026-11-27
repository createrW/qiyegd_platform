/**
 * 验收 AE5：向运行中栈的开通队列重复投递已成功的执行（同 jobId 与不同 jobId），实例与尝试数不变。
 */
import { Job } from 'bull'
import mysql from 'mysql2/promise'

import { PROVISION_JOB, PROVISION_JOB_KEEP } from '~/modules/resource-ticket/resource-ticket.constants'

import { ApiClient, closeApiClients, sleep, ticketBody, waitForTicket } from '../support/api-client'
import { countRows, mockCounts, openProvisionQueue, openStackDb, setMockMode } from '../support/mock-mode'

describe('验收：重复消息（AE5）', () => {
  let employee: ApiClient
  let manager: ApiClient
  let admin: ApiClient
  let db: mysql.Connection
  const queue = openProvisionQueue()

  async function waitFinished(job: Job): Promise<{ state: string, returnvalue: unknown }> {
    for (let i = 0; i < 60; i++) {
      const fresh = await queue.getJob(job.id)
      const state = fresh ? await fresh.getState() : 'missing'
      if (state === 'completed' || state === 'failed')
        return { state, returnvalue: fresh.returnvalue }
      await sleep(500)
    }
    throw new Error(`job ${job.id} 未在 30 秒内完成`)
  }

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

  it('covers AE5：重复投递（同 jobId 与不同 jobId）不新增尝试、不新增实例、工单不变', async () => {
    const ticket = (await employee.post('/res/tickets', ticketBody('验收重复消息'))).data.ticket
    await manager.post(`/res/tickets/${ticket.id}/approve`, { version: ticket.version })
    const done = await waitForTicket(employee, ticket.id, ['PROVISIONED'], 30_000)
    const executionId = done.executions[0].id
    const before = {
      ticket: done.ticket,
      attempts: await countRows(db, 'res_ticket_attempt', ticket.id),
      mock: await mockCounts(db, ticket.id),
    }

    // 同 jobId：旧 job 仍保留时 bull 直接返回原 job；删除后再投递则会被 worker 实际消费
    const sameIdWhileKept = await queue.add(PROVISION_JOB, { executionId }, { jobId: `exec-${executionId}`, attempts: 3 })
    expect(await sameIdWhileKept.getState()).toBe('completed')
    await sameIdWhileKept.remove()
    const sameId = await queue.add(PROVISION_JOB, { executionId }, { jobId: `exec-${executionId}`, attempts: 3, ...PROVISION_JOB_KEEP })
    const differentId = await queue.add(PROVISION_JOB, { executionId }, { jobId: `dup-${executionId}-${Date.now()}`, attempts: 3, ...PROVISION_JOB_KEEP })

    expect(await waitFinished(sameId)).toEqual({ state: 'completed', returnvalue: 'SKIPPED' })
    expect(await waitFinished(differentId)).toEqual({ state: 'completed', returnvalue: 'SKIPPED' })

    const after = await waitForTicket(employee, ticket.id, ['PROVISIONED'], 5_000)
    expect(after.ticket).toEqual(before.ticket)
    expect(await countRows(db, 'res_ticket_attempt', ticket.id)).toBe(before.attempts)
    expect(await mockCounts(db, ticket.id)).toEqual(before.mock)
    expect(before.mock.instances).toBe(1)
  })
})
