/**
 * 崩溃恢复（AE8）与投递丢失（AE9）的分阶段步骤：由宿主脚本 `scripts/devenv.sh crash-test` 在 dev 容器内按阶段调用，
 * 停止与启动 worker 由宿主脚本完成。每个阶段失败时以非零码退出。
 *
 *   prepare-crash                  timeout 模式下提交并同意，等到尝试进入执行中，输出 TICKET_ID
 *   assert-worker <online|offline> 轮询 /meta 直到执行器状态符合预期
 *   verify-crash <ticketId> <workerStartedAt>  等待开通完成，断言被打断的尝试为 INTERRUPTED、实例为 1，并输出恢复耗时
 *   prepare-lost                   （worker 已停止）提交并同意，删除队列中的对应 job，输出 TICKET_ID
 *   verify-lost <ticketId>         等待开通完成，断言出现系统补投事件、实例为 1
 *   reset-mode                     模拟云模式复位为 success
 */
import { ApiClient, closeApiClients, sleep, ticketBody, waitForTicket } from '../support/api-client'
import { mockCounts, openProvisionQueue, openStackDb, setMockMode } from '../support/mock-mode'

function assert(condition: unknown, message: string): asserts condition {
  if (!condition)
    throw new Error(`断言失败：${message}`)
}

function log(message: string): void {
  console.log(`[recovery] ${message}`)
}

async function clients() {
  const [employee, manager, admin] = await Promise.all([
    ApiClient.login('a_emp1'),
    ApiClient.login('a_mgr'),
    ApiClient.login('admin', 'a123456'),
  ])
  return { employee, manager, admin }
}

async function prepareCrash(): Promise<void> {
  const { employee, manager, admin } = await clients()
  await setMockMode(admin, 'timeout')
  const ticket = (await employee.post('/res/tickets', ticketBody('崩溃恢复验收：开通中强制停止 worker'))).data.ticket
  assert((await manager.post(`/res/tickets/${ticket.id}/approve`, { version: ticket.version })).code === 200, '同意失败')
  const detail = await waitForTicket(employee, ticket.id, d => d.executions[0]?.attempts.some((attempt: any) => attempt.status === 'RUNNING'), 15_000, 300)
  const running = detail.executions[0].attempts.find((attempt: any) => attempt.status === 'RUNNING')
  log(`工单 ${ticket.id} 第 ${running.attemptNo} 次尝试执行中（执行者 ${running.workerId}），mock 处于 timeout 模式`)
  console.log(`TICKET_ID=${ticket.id}`)
}

async function assertWorker(expected: string, timeoutMs: number): Promise<void> {
  const { employee } = await clients()
  const startedAt = Date.now()
  let worker: any = null
  while (Date.now() - startedAt < timeoutMs) {
    worker = (await employee.get('/res/tickets/meta')).data.worker
    if (worker.online === (expected === 'online'))
      break
    await sleep(1000)
  }
  assert(worker && worker.online === (expected === 'online'), `执行器应为 ${expected}，实际 ${JSON.stringify(worker)}`)
  log(`/meta 报告执行器${worker.online ? '在线' : '离线'}（在线数 ${worker.workers}，最近心跳 ${worker.lastSeenAt}）`)
}

/** docker inspect 的 StartedAt 带纳秒，截断到毫秒再解析 */
function parseStartedAt(value: string): number {
  const normalized = value.replace(/(\.\d{3})\d*/, '$1')
  const parsed = Date.parse(normalized)
  assert(!Number.isNaN(parsed), `无法解析 worker 启动时间 ${value}`)
  return parsed
}

async function verifyCrash(ticketId: number, workerStartedAt: string): Promise<void> {
  const { employee, admin } = await clients()
  const db = await openStackDb()
  try {
    const startedAt = parseStartedAt(workerStartedAt)
    const detail = await waitForTicket(employee, ticketId, ['PROVISIONED', 'PROVISION_FAILED'], 90_000, 500)
    const observedAt = Date.now()
    assert(detail.ticket.status === 'PROVISIONED', `工单应已开通，实际 ${detail.ticket.status}`)
    const attempts = detail.executions[0].attempts
    log(`尝试记录：${attempts.map((attempt: any) => `#${attempt.attemptNo} ${attempt.status}${attempt.errorCode ? ` ${attempt.errorCode}` : ''}`).join(' | ')}`)
    assert(attempts.some((attempt: any) => attempt.status === 'INTERRUPTED'), '应有被打断（INTERRUPTED）的尝试')
    assert(attempts.at(-1).status === 'SUCCEEDED', '最后一次尝试应成功')
    const counts = await mockCounts(db, ticketId)
    log(`模拟云：实例 ${counts.instances} 台，请求结果 ${counts.outcomes.join(' > ')}`)
    assert(counts.instances === 1, `模拟云实例应为 1，实际 ${counts.instances}`)
    const types = detail.events.map((event: any) => event.eventType)
    assert(types.includes('ATTEMPT_INTERRUPTED') && types.at(-1) === 'PROVISIONED', `事件不完整：${types.join(' > ')}`)
    log(`事件：${types.join(' > ')}`)
    log(`实测恢复耗时（worker 容器启动 → 观察到已开通，轮询间隔 500ms）：${observedAt - startedAt}ms`)
  }
  finally {
    await setMockMode(admin, 'success')
    await db.end()
  }
}

async function prepareLost(): Promise<void> {
  const { employee, manager, admin } = await clients()
  await setMockMode(admin, 'success')
  const queue = openProvisionQueue()
  try {
    const ticket = (await employee.post('/res/tickets', ticketBody('投递丢失验收：删除 bull 任务'))).data.ticket
    assert((await manager.post(`/res/tickets/${ticket.id}/approve`, { version: ticket.version })).code === 200, '同意失败')
    const detail = (await employee.get(`/res/tickets/${ticket.id}`)).data
    const executionId = detail.executions[0].id
    const job = await queue.getJob(`exec-${executionId}`)
    assert(job, `队列中应有 exec-${executionId}`)
    const state = await job.getState()
    assert(state === 'waiting', `worker 已停止，job 应处于 waiting，实际 ${state}`)
    await job.remove()
    assert(!(await queue.getJob(`exec-${executionId}`)), 'job 删除失败')
    log(`工单 ${ticket.id}（执行轮次 ${executionId}）的 bull 任务已删除，模拟投递丢失`)
    console.log(`TICKET_ID=${ticket.id}`)
  }
  finally {
    await queue.close()
  }
}

async function verifyLost(ticketId: number): Promise<void> {
  const { employee } = await clients()
  const db = await openStackDb()
  try {
    const startedAt = Date.now()
    const detail = await waitForTicket(employee, ticketId, ['PROVISIONED', 'PROVISION_FAILED'], 60_000, 500)
    assert(detail.ticket.status === 'PROVISIONED', `工单应已开通，实际 ${detail.ticket.status}`)
    const requeued = detail.events.find((event: any) => event.eventType === 'EXECUTION_REQUEUED')
    assert(requeued && requeued.actorType === 'SYSTEM', '应出现系统补投（EXECUTION_REQUEUED，SYSTEM）事件')
    log(`补投事件：${JSON.stringify(requeued.detail)}`)
    const counts = await mockCounts(db, ticketId)
    assert(counts.instances === 1, `模拟云实例应为 1，实际 ${counts.instances}`)
    log(`事件：${detail.events.map((event: any) => event.eventType).join(' > ')}`)
    log(`verify 阶段开始（worker 已启动）后 ${Date.now() - startedAt}ms 内观察到已开通`)
  }
  finally {
    await db.end()
  }
}

async function main(): Promise<void> {
  const [phase, ...args] = process.argv.slice(2)
  switch (phase) {
    case 'prepare-crash':
      return prepareCrash()
    case 'assert-worker':
      return assertWorker(args[0], Number(args[1] ?? 20_000))
    case 'verify-crash':
      return verifyCrash(Number(args[0]), args[1])
    case 'prepare-lost':
      return prepareLost()
    case 'verify-lost':
      return verifyLost(Number(args[0]))
    case 'reset-mode':
      return setMockMode((await clients()).admin, 'success')
    default:
      throw new Error(`未知阶段：${phase ?? '（空）'}`)
  }
}

main()
  .then(async () => {
    await closeApiClients()
  })
  .catch(async (error) => {
    console.error(`[recovery] ${(error as Error).message}`)
    await closeApiClients()
    process.exit(1)
  })
