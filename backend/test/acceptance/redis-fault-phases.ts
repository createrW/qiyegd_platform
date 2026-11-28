/**
 * Redis 故障注入（计划 002 U2，KTD6）的分阶段步骤：由宿主脚本 `scripts/devenv.sh redis-fault-test` 在 dev 容器内按阶段调用，
 * Redis 的停止 / 启动、暂停 / 恢复与 ACL 变更由宿主脚本完成。每个阶段失败时以非零码退出。
 *
 * 故障期间无法登录（验证码存于 Redis），因此 prepare 在 Redis 正常时登录，把会话写入 dev 容器内的临时文件（权限 600），
 * 令牌不输出到日志。`[obs]` 行是单次观测，只记录不设阈值，不作性能结论；断言只覆盖最终收敛、实例数与事件可解释性。
 *
 *   assert-online              轮询 /meta 直到执行器在线（Redis 正常时调用）
 *   prepare <stop|pause|acl>   登录并缓存会话，提交一张待审批工单；stop / pause 另造一条“已排队但无 job”的对账候选，
 *                              并注销一个 a_emp2 的令牌（计划 003 AE13，注销后先确认它已被拒绝）；acl 另造一张开通失败、待重试的工单
 *   act <stop|pause|acl>       故障期间：审批与 /meta（acl 另做重试），均带客户端超时并计时；
 *                              stop / pause 另用已注销的令牌请求工单列表，断言拿不到成功响应
 *   sample-locks <ms>          故障期间另开 MySQL 连接，采样执行轮次行锁的持有情况
 *   verify <stop|pause|acl>    故障复位后：等待收敛，断言每张工单已开通、模拟云实例为 1、事件可解释
 *   reset                      复位模拟云模式为 success 并恢复开通队列（幂等，供宿主脚本退出时调用）
 */
import type mysql from 'mysql2/promise'

import { readFile, rm, writeFile } from 'node:fs/promises'

import { ApiClient, sleep, ticketBody, waitForTicket } from '../support/api-client'
import { mockCounts, openProvisionQueue, openStackDb, setMockMode } from '../support/mock-mode'
import { assert, phaseLogger, resetStack, runPhases, waitForWorker } from '../support/phase-helpers'

type FaultMode = 'stop' | 'pause' | 'acl'
type Role = 'employee' | 'manager' | 'admin'

/** 客户端等待上限：覆盖前端 axios 10 秒超时的口径并留余量 */
const CLIENT_TIMEOUT_MS = 15_000
const CONVERGE_TIMEOUT_MS = 90_000

interface FaultState {
  mode: FaultMode
  sessions: Record<Role, { username: string, token: string }>
  /** 故障期间审批的工单 */
  approveTicket: { id: number, version: number }
  /** stop / pause：故障前已同意、但 bull job 已删除的工单，用来观察对账器在 Redis 故障期间补投时的持锁 */
  candidateTicketId?: number
  /** acl：故障前已开通失败、故障期间重试的工单 */
  retryTicket?: { id: number, expectedRound: number }
  /** stop / pause：故障前已注销的 a_emp2 令牌（计划 003 AE13） */
  revokedSession?: { username: string, token: string }
}

interface Timed<T> {
  ms: number
  result?: T
  error?: string
}

const { log, obs } = phaseLogger('redis-fault')

function parseMode(value: string | undefined): FaultMode {
  assert(value === 'stop' || value === 'pause' || value === 'acl', `未知故障模式：${value ?? '（空）'}`)
  return value
}

function statePath(mode: FaultMode): string {
  return `/tmp/redis-fault-${mode}.json`
}

async function loadState(mode: FaultMode): Promise<FaultState> {
  return JSON.parse(await readFile(statePath(mode), 'utf8')) as FaultState
}

function clientsOf(state: FaultState): Record<Role, ApiClient> {
  const { employee, manager, admin } = state.sessions
  return {
    employee: ApiClient.fromToken(employee.username, employee.token),
    manager: ApiClient.fromToken(manager.username, manager.token),
    admin: ApiClient.fromToken(admin.username, admin.token),
  }
}

async function timed<T>(run: () => Promise<T>): Promise<Timed<T>> {
  const startedAt = Date.now()
  try {
    const result = await run()
    return { ms: Date.now() - startedAt, result }
  }
  catch (error) {
    const err = error as Error
    const reason = err.name === 'TimeoutError' ? `客户端 ${CLIENT_TIMEOUT_MS}ms 超时中止` : `请求异常 ${err.name}: ${err.message}`
    return { ms: Date.now() - startedAt, error: reason }
  }
}

function describe(outcome: Timed<{ http: number, code: number, message: string }>): string {
  if (outcome.error)
    return `${outcome.error}，耗时 ${outcome.ms}ms`
  const { http, code, message } = outcome.result!
  return `HTTP ${http}，code ${code}${message ? `（${message}）` : ''}，耗时 ${outcome.ms}ms`
}

function eventTypes(detail: any): string[] {
  return detail.events.map((event: any) => event.eventType)
}

async function assertOnline(timeoutMs: number): Promise<void> {
  const worker = await waitForWorker(await ApiClient.login('a_emp1'), current => Boolean(current?.online), timeoutMs)
  assert(worker?.online, `执行器应在线，实际 ${JSON.stringify(worker)}`)
  log(`/meta 报告执行器在线（在线数 ${worker.workers}）`)
}

/** 全局暂停队列后同意并删除 job：轮次停在 QUEUED 且队列无 job，达到对账最小年龄后由对账器补投 */
async function prepareRequeueCandidate(employee: ApiClient, manager: ApiClient, mode: FaultMode): Promise<number> {
  const queue = openProvisionQueue()
  try {
    await queue.pause()
    const ticket = (await employee.post('/res/tickets', ticketBody(`Redis 故障注入（${mode}）：对账候选`))).data.ticket
    assert((await manager.post(`/res/tickets/${ticket.id}/approve`, { version: ticket.version })).code === 200, '对账候选同意失败')
    const executionId = (await employee.get(`/res/tickets/${ticket.id}`)).data.executions[0].id
    const job = await queue.getJob(`exec-${executionId}`)
    assert(job, `队列中应有 exec-${executionId}`)
    await job.remove()
    log(`对账候选：工单 ${ticket.id}（执行轮次 ${executionId}）已同意，job 已删除，等待对账器在故障期间补投`)
    return ticket.id
  }
  finally {
    await queue.resume()
    await queue.close()
  }
}

/**
 * 计划 003 AE13：注销一个令牌并确认它在 Redis 正常时已被拒绝，供故障期间检查鉴权是否“失败即拒绝”。
 * 用 a_emp2：未开启多端登录时注销会让该用户的其他会话一并失效，不能影响本实验缓存的其他会话
 */
async function prepareRevokedSession(): Promise<FaultState['revokedSession']> {
  const revoked = await ApiClient.login('a_emp2')
  const logout = await revoked.get('/account/logout')
  assert(logout.code === 200, `注销失败：${logout.code} ${logout.message}`)
  const control = await revoked.get('/res/tickets/mine?page=1&pageSize=1')
  assert(control.code !== 200, `Redis 正常时已注销的令牌应被拒绝，实际 code ${control.code}`)
  log(`已注销 a_emp2 的一个令牌；Redis 正常时用它请求返回 HTTP ${control.http}，code ${control.code}（${control.message}）`)
  return { username: revoked.username, token: revoked.sessionToken() }
}

/** fail 模式下让一张工单自动尝试耗尽、置为开通失败，供故障期间手动重试 */
async function prepareFailedTicket(employee: ApiClient, manager: ApiClient, admin: ApiClient): Promise<FaultState['retryTicket']> {
  await setMockMode(admin, 'fail')
  try {
    const ticket = (await employee.post('/res/tickets', ticketBody('Redis 故障注入（acl）：故障期间重试'))).data.ticket
    assert((await manager.post(`/res/tickets/${ticket.id}/approve`, { version: ticket.version })).code === 200, '待重试工单同意失败')
    const failed = await waitForTicket(employee, ticket.id, ['PROVISION_FAILED', 'PROVISIONED'], 60_000, 500)
    assert(failed.ticket.status === 'PROVISION_FAILED', `待重试工单应开通失败，实际 ${failed.ticket.status}`)
    log(`待重试工单 ${ticket.id} 已开通失败（第 ${failed.executions[0].roundNo} 轮）`)
    return { id: ticket.id, expectedRound: failed.executions[0].roundNo }
  }
  finally {
    await setMockMode(admin, 'success')
  }
}

async function prepare(mode: FaultMode): Promise<void> {
  const [employee, manager, admin] = await Promise.all([
    ApiClient.login('a_emp1'),
    ApiClient.login('a_mgr'),
    ApiClient.login('admin', 'a123456'),
  ])
  await setMockMode(admin, 'success')
  const ticket = (await employee.post('/res/tickets', ticketBody(`Redis 故障注入（${mode}）：故障期间审批`))).data.ticket
  assert(ticket?.id, '提交待审批工单失败')
  const state: FaultState = {
    mode,
    sessions: {
      employee: { username: employee.username, token: employee.sessionToken() },
      manager: { username: manager.username, token: manager.sessionToken() },
      admin: { username: admin.username, token: admin.sessionToken() },
    },
    approveTicket: { id: ticket.id, version: ticket.version },
  }
  if (mode === 'acl') {
    state.retryTicket = await prepareFailedTicket(employee, manager, admin)
  }
  else {
    state.candidateTicketId = await prepareRequeueCandidate(employee, manager, mode)
    state.revokedSession = await prepareRevokedSession()
  }
  await writeFile(statePath(mode), JSON.stringify(state), { mode: 0o600 })
  log(`准备完成：待审批工单 ${ticket.id}`)
}

async function act(mode: FaultMode): Promise<void> {
  const state = await loadState(mode)
  const { employee, manager } = clientsOf(state)
  const { id, version } = state.approveTicket
  const [approve, meta] = await Promise.all([
    timed(() => manager.post(`/res/tickets/${id}/approve`, { version }, CLIENT_TIMEOUT_MS)),
    timed(() => employee.get('/res/tickets/meta', CLIENT_TIMEOUT_MS)),
  ])
  obs(`故障期间审批工单 ${id}：${describe(approve)}`)
  obs(`故障期间 /meta：${describe(meta)}${meta.result?.data?.worker ? `，执行器 ${JSON.stringify(meta.result.data.worker)}` : ''}`)
  if (mode !== 'acl') {
    await assertRevokedStillRejected(state)
    return
  }

  // acl 只拒绝脚本命令：鉴权所用的普通读写正常，因此审批应成功、入队失败并留下 ENQUEUE_FAILED，等待对账补投
  assert(approve.result?.code === 200, `acl 下审批应成功，实际 ${describe(approve)}`)
  const detail = (await employee.get(`/res/tickets/${id}`, CLIENT_TIMEOUT_MS)).data
  assert(detail.ticket.status === 'PROVISIONING', `审批后应为开通中，实际 ${detail.ticket.status}`)
  assert(eventTypes(detail).includes('ENQUEUE_FAILED'), `应有 ENQUEUE_FAILED 事件，实际 ${eventTypes(detail).join(' > ')}`)
  const queue = openProvisionQueue()
  try {
    assert(!(await queue.getJob(`exec-${detail.executions[0].id}`)), `入队失败后队列中不应有 exec-${detail.executions[0].id}`)
  }
  finally {
    await queue.close()
  }
  log(`工单 ${id} 审批成功、入队失败（ENQUEUE_FAILED），队列中无对应 job`)

  const retryTicket = state.retryTicket!
  const retry = await timed(() => employee.post(`/res/tickets/${retryTicket.id}/retry`, { expectedRound: retryTicket.expectedRound }, CLIENT_TIMEOUT_MS))
  obs(`故障期间重试工单 ${retryTicket.id}：${describe(retry)}`)
  assert(retry.result?.code === 200, `acl 下重试应成功，实际 ${describe(retry)}`)
  const retried = (await employee.get(`/res/tickets/${retryTicket.id}`, CLIENT_TIMEOUT_MS)).data
  const lastEnqueueFailed = retried.events.filter((event: any) => event.eventType === 'ENQUEUE_FAILED').length
  assert(lastEnqueueFailed >= 1, `重试后应有 ENQUEUE_FAILED 事件，实际 ${eventTypes(retried).join(' > ')}`)
  log(`工单 ${retryTicket.id} 重试成功、入队失败（ENQUEUE_FAILED）`)
}

/** 计划 003 AE13：故障期间已注销的令牌拿不到成功响应——守卫查不到黑名单时应失败，而不是放行 */
async function assertRevokedStillRejected(state: FaultState): Promise<void> {
  const session = state.revokedSession
  assert(session, '缺少已注销的会话（prepare 阶段应已生成）')
  const revoked = ApiClient.fromToken(session.username, session.token)
  const outcome = await timed(() => revoked.get('/res/tickets/mine?page=1&pageSize=1', CLIENT_TIMEOUT_MS))
  obs(`故障期间用已注销的令牌请求工单列表：${describe(outcome)}`)
  const succeeded = outcome.result !== undefined && outcome.result.http >= 200 && outcome.result.http < 300 && outcome.result.code === 200
  assert(!succeeded, `故障期间已注销的令牌不应拿到成功响应，实际 ${describe(outcome)}`)
  log('故障期间已注销的令牌没有拿到成功响应')
}

async function sampleLocks(durationMs: number): Promise<void> {
  const db = await openStackDb()
  const longest = new Map<string, number>()
  let samples = 0
  try {
    const startedAt = Date.now()
    while (Date.now() - startedAt < durationMs) {
      const [rows] = await db.query<mysql.RowDataPacket[]>(
        `SELECT t.trx_id AS trxId, TIMESTAMPDIFF(MICROSECOND, t.trx_started, NOW(6)) DIV 1000 AS ageMs
           FROM performance_schema.data_locks l
           JOIN information_schema.innodb_trx t ON t.trx_id = l.ENGINE_TRANSACTION_ID
          WHERE l.OBJECT_SCHEMA = DATABASE() AND l.OBJECT_NAME = 'res_ticket_execution' AND l.LOCK_TYPE = 'RECORD'`,
      )
      samples++
      for (const row of rows)
        longest.set(String(row.trxId), Math.max(longest.get(String(row.trxId)) ?? 0, Number(row.ageMs)))
      await sleep(500)
    }
  }
  finally {
    await db.end()
  }
  if (longest.size === 0)
    obs(`执行轮次行锁采样 ${samples} 次（间隔 500ms，共 ${durationMs}ms）：未观察到持有行锁的事务`)
  else
    obs(`执行轮次行锁采样 ${samples} 次（间隔 500ms，共 ${durationMs}ms）：观察到 ${longest.size} 个持锁事务，各自已持续的最长时间 ${[...longest.values()].map(ms => `${ms}ms`).join('、')}`)
}

async function verify(mode: FaultMode): Promise<void> {
  const state = await loadState(mode)
  const { employee, manager } = clientsOf(state)
  const db = await openStackDb()
  try {
    const recoveredAt = Date.now()
    const { id, version } = state.approveTicket
    // 故障期间的审批可能没到达业务层（鉴权层失败或客户端已放弃），也可能在恢复后才生效
    const approved = await waitForTicket(employee, id, detail => detail.ticket.status !== 'PENDING_APPROVAL', 10_000, 500).catch(() => null)
    if (approved) {
      obs(`故障期间的审批已生效（恢复后 ${Date.now() - recoveredAt}ms 内观察到 ${approved.ticket.status}）`)
    }
    else {
      const again = await manager.post(`/res/tickets/${id}/approve`, { version })
      obs(`故障期间的审批未生效，恢复后再次审批：HTTP ${again.http}，code ${again.code}`)
      // 2002 / 2003：挂起的那次审批恰好在此期间生效，这次作为重复审批被拒绝，仍只有一次有效执行
      assert([200, 2002, 2003].includes(again.code), `再次审批应成功或作为重复审批被拒绝，实际 ${again.code} ${again.message}`)
    }

    const ticketIds = [id, state.candidateTicketId, state.retryTicket?.id].filter((value): value is number => typeof value === 'number')
    for (const ticketId of ticketIds) {
      const detail = await waitForTicket(employee, ticketId, ['PROVISIONED', 'PROVISION_FAILED'], CONVERGE_TIMEOUT_MS, 500)
      const types = eventTypes(detail)
      obs(`工单 ${ticketId}：恢复后 ${Date.now() - recoveredAt}ms 内观察到 ${detail.ticket.status}；事件 ${types.join(' > ')}`)
      assert(detail.ticket.status === 'PROVISIONED', `工单 ${ticketId} 应已开通，实际 ${detail.ticket.status}`)
      assert(types.at(-1) === 'PROVISIONED', `工单 ${ticketId} 的最后一个事件应为 PROVISIONED`)
      const counts = await mockCounts(db, ticketId)
      assert(counts.instances === 1, `工单 ${ticketId} 的模拟云实例应为 1，实际 ${counts.instances}`)
      if (ticketId === state.candidateTicketId) {
        // 对账补投超过等待上限被放弃后，滞留在 ioredis 离线队列或 socket 中的命令可能在 Redis 恢复后迟到成功：job 照常被处理，
        // 但已回滚的事务里没有补投事件（计划 002 KTD3 已接受的审计空缺）。两种恢复路径都只开通一次，这里如实记录走了哪一条
        obs(types.includes('EXECUTION_REQUEUED')
          ? `对账候选 ${ticketId} 由对账器补投恢复（有 EXECUTION_REQUEUED 事件）`
          : `对账候选 ${ticketId} 由迟到成功的补投命令恢复（无 EXECUTION_REQUEUED 事件，属已知审计空缺）`)
      }
      if (mode === 'acl')
        assert(types.includes('ENQUEUE_FAILED') && types.includes('EXECUTION_REQUEUED'), `工单 ${ticketId} 应先入队失败、再由对账补投`)
    }
    log(`全部 ${ticketIds.length} 张工单已开通，各自模拟云实例为 1`)
  }
  finally {
    await db.end()
    await rm(statePath(mode), { force: true })
  }
}

async function reset(): Promise<void> {
  await resetStack()
  log('模拟云模式已复位为 success，开通队列未处于暂停')
}

async function main(): Promise<void> {
  const [phase, arg] = process.argv.slice(2)
  switch (phase) {
    case 'assert-online':
      return assertOnline(30_000)
    case 'prepare':
      return prepare(parseMode(arg))
    case 'act':
      return act(parseMode(arg))
    case 'sample-locks':
      return sampleLocks(Number(arg ?? 30_000))
    case 'verify':
      return verify(parseMode(arg))
    case 'reset':
      return reset()
    default:
      throw new Error(`未知阶段：${phase ?? '（空）'}`)
  }
}

runPhases('redis-fault', main)
