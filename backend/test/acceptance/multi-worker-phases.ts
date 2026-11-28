/**
 * 多 worker 副本验证（计划 002 U8，KTD8）的分阶段步骤：由宿主脚本 `scripts/devenv.sh multi-worker-test` 在 dev 容器内按阶段调用，
 * 副本的扩缩、`kill -9` 与日志收集由宿主脚本完成。每个阶段失败时以非零码退出。`[obs]` 行是单次观测，不作吞吐或容量结论。
 *
 *   assert-worker-count <n>     轮询 /meta 直到在线执行器数量等于 n
 *   prepare control             三个子场景，都不杀进程：
 *                                 任务丢失：暂停队列后审批 4 张工单并删除它们的任务，两个副本各自的对账器面对同一批候选；
 *                                 租约竞争：timeout 模式下审批 4 张，趁尝试还在执行，为每个轮次追加 3 个重复任务，由空闲的执行槽去抢同一轮次；
 *                                 并发审批：success 模式下并发提交并审批 12 张，并为每个轮次追加 1 个重复任务。
 *                               张数可用环境变量 MULTI_WORKER_LOST、MULTI_WORKER_CONTENDED、MULTI_WORKER_TICKETS 调整
 *   prepare kill [延迟毫秒]     timeout 模式下并发提交并审批 20 张工单（MULTI_WORKER_KILL_TICKETS 可调），审批完成后等待指定的延迟
 *                               （默认 0），再选出持有“刚开始的首次尝试”最多的副本，输出 `KILL_HOST=<主机名>`；随后原地等待
 *                               宿主脚本杀掉该副本并创建标记文件，确认它遗留了执行中的尝试，再把模拟云切回 success。
 *                               两个副本共 8 个执行槽、每次首次尝试约 5 秒，20 张工单分三批开始：延迟 0 落在第一批，
 *                               约 5.5 秒落在第二批（第一批在退避等待），约 10.5 秒落在第三批（第一批已开通、第二批在退避等待）。
 *                               没有等到合适的尝试、被杀副本没有遗留尝试、或超出 15 秒的时间上限，都以退出码 3 表示本次实验作废
 *                               （不计入通过，也不算失败）
 *   verify <control|kill|void> [主机名]
 *                               等待全部工单收敛并断言：每张工单已开通、恰好一台实例、恰好一条成功尝试、租约已释放、无残留任务。
 *                               control 另断言：任务丢失的轮次各被补投恰好一次；租约竞争的轮次在 worker 日志里都有
 *                               “租约仍由其他执行者持有”的跳过记录，且至少一次来自持有租约之外的副本
 *                               （日志由宿主脚本收集到 /tmp/multi-worker-worker.log，每行以副本主机名开头）
 *   reset                       模拟云模式复位为 success，并恢复可能被本脚本暂停的队列（幂等，供宿主脚本退出时调用）
 */
import type mysql from 'mysql2/promise'

import { access, readFile, rm, writeFile } from 'node:fs/promises'

import { PROVISION_JOB, PROVISION_JOB_KEEP } from '~/modules/resource-ticket/resource-ticket.constants'

import { ApiClient, closeApiClients, sleep, ticketBody } from '../support/api-client'
import { openProvisionQueue, openStackDb, setMockMode } from '../support/mock-mode'

type Mode = 'control' | 'kill' | 'void'
type ProvisionQueue = ReturnType<typeof openProvisionQueue>

const STATE_PATH = '/tmp/multi-worker.json'
/** 宿主脚本杀掉副本之后在 dev 容器里创建的标记文件 */
const KILLED_MARKER_PATH = '/tmp/multi-worker.killed'
/** 宿主脚本收集的各副本日志，每行以副本主机名开头 */
const WORKER_LOG_PATH = '/tmp/multi-worker-worker.log'
const TICKET_COUNT = Number(process.env.MULTI_WORKER_TICKETS ?? 12)
const LOST_COUNT = Number(process.env.MULTI_WORKER_LOST ?? 4)
/** 必须小于两个副本的执行槽总数（2 × 4），否则没有空闲的执行槽去取重复任务 */
const CONTENDED_COUNT = Number(process.env.MULTI_WORKER_CONTENDED ?? 4)
const DUPLICATES_PER_CONTENDED = 3
/** kill 组每轮的工单数：要多于两批（2 × 8 个执行槽），才有第三批可供 kill 落点 */
const KILL_TICKET_COUNT = Number(process.env.MULTI_WORKER_KILL_TICKETS ?? 20)
/** “刚开始”的判定：首次尝试开始不超过 3 秒，离 5 秒的调用超时还有余量，宿主脚本来得及动手 */
const FRESH_ATTEMPT_SECONDS = 3
/** 等待收敛的上限：被杀副本遗留的任务要等 bull 锁过期（15 秒）后由存活副本接手；任务丢失的轮次要等对账最小年龄（20 秒）后补投 */
const CONVERGE_TIMEOUT_MS = 120_000
/**
 * timeout 模式的时间上限。计划按“每次尝试约 5 秒超时、约 27 秒耗尽 3 次自动尝试”估算，要求审批后 15 秒内切回 success。
 * 实测只有首次尝试会超时：模拟云在 6.5 秒时仍会建出实例，之后的重试直接拿到它并成功，并不会耗尽。
 * 这里仍保留 15 秒作为保守上限，超出时本次实验作废。
 */
const TIMEOUT_MODE_BUDGET_MS = 15_000
/** 等尝试进入执行中的上限（kill 组从本轮指定的延迟算起） */
const BUSY_WAIT_MS = 5000
/** 退出码 3：本次实验作废（被杀的副本没有遗留执行中的尝试，或超出了 timeout 模式的时间预算） */
const VOID_EXIT_CODE = 3

const LEASE_SKIP_LOG = /跳过：执行轮次 (\d+) 的租约仍由其他执行者持有/
const DUPLICATE_SKIP_LOG = /跳过：执行轮次 \d+ 已是 [A-Z_]+（重复消息）/

interface Batch {
  ticketIds: number[]
  executionIds: number[]
}

interface State extends Batch {
  /** control：任务被删除、只能由对账器补投的轮次 */
  lostExecutionIds: number[]
  /** control：追加重复任务时正在执行的轮次，以及当时持有租约的副本 */
  contended: { executionId: number, holder: string }[]
}

interface Pair {
  applicant: ApiClient
  approver: ApiClient
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition)
    throw new Error(`断言失败：${message}`)
}

function log(message: string): void {
  console.log(`[multi-worker] ${message}`)
}

function obs(message: string): void {
  console.log(`[multi-worker][obs] ${message}（单次观测）`)
}

async function loadState(): Promise<State> {
  return JSON.parse(await readFile(STATE_PATH, 'utf8')) as State
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false)
}

async function rows(db: mysql.Connection, sql: string, params: unknown[]): Promise<mysql.RowDataPacket[]> {
  const [result] = await db.query<mysql.RowDataPacket[]>(sql, params)
  return result
}

async function count(db: mysql.Connection, sql: string, params: unknown[]): Promise<number> {
  return Number((await rows(db, sql, params))[0].n)
}

async function assertWorkerCount(expected: number, timeoutMs = 45_000): Promise<void> {
  const employee = await ApiClient.login('a_emp1')
  const startedAt = Date.now()
  let worker: any = null
  while (Date.now() - startedAt < timeoutMs) {
    worker = (await employee.get('/res/tickets/meta')).data?.worker
    if (worker?.online && worker.workers === expected)
      break
    await sleep(1000)
  }
  assert(worker?.online && worker.workers === expected, `在线执行器应为 ${expected} 个，实际 ${JSON.stringify(worker)}`)
  log(`/meta 报告在线执行器 ${worker.workers} 个`)
}

async function loginAll(): Promise<{ pairs: Pair[], admin: ApiClient }> {
  const [aEmp1, aEmp2, bEmp1, aMgr, bMgr, admin] = await Promise.all([
    ApiClient.login('a_emp1'),
    ApiClient.login('a_emp2'),
    ApiClient.login('b_emp1'),
    ApiClient.login('a_mgr'),
    ApiClient.login('b_mgr'),
    ApiClient.login('admin', 'a123456'),
  ])
  return {
    admin,
    pairs: [
      { applicant: aEmp1, approver: aMgr },
      { applicant: aEmp2, approver: aMgr },
      { applicant: bEmp1, approver: bMgr },
    ],
  }
}

/** 并发提交并审批 n 张工单，返回工单 id 与对应的执行轮次 id（同序） */
async function submitAndApprove(db: mysql.Connection, pairs: Pair[], n: number, purpose: string): Promise<Batch> {
  const submitted = await Promise.all(Array.from({ length: n }, async (_, index) => {
    const { applicant, approver } = pairs[index % pairs.length]
    const result = await applicant.post('/res/tickets', ticketBody(`${purpose}第 ${index + 1} 张`))
    assert(result.code === 200 && result.data?.ticket?.id, `提交失败：${result.code} ${result.message}`)
    return { ticket: result.data.ticket, approver }
  }))
  const approvals = await Promise.all(submitted.map(({ ticket, approver }) => approver.post(`/res/tickets/${ticket.id}/approve`, { version: ticket.version })))
  assert(approvals.every(result => result.code === 200), `并发审批应全部成功，实际业务码 ${approvals.map(result => result.code).join(',')}`)

  const ticketIds: number[] = submitted.map(item => item.ticket.id)
  const byTicket = new Map((await rows(db, 'SELECT id, ticket_id FROM res_ticket_execution WHERE ticket_id IN (?)', [ticketIds]))
    .map(row => [Number(row.ticket_id), Number(row.id)]))
  const executionIds = ticketIds.map((ticketId) => {
    const executionId = byTicket.get(ticketId)
    assert(executionId, `工单 ${ticketId} 审批后应有执行轮次`)
    return executionId
  })
  return { ticketIds, executionIds }
}

/** 指定轮次里正在执行的尝试：轮次 id → 执行它的副本（workerId 的主机名前缀） */
async function runningHolders(db: mysql.Connection, executionIds: number[]): Promise<Map<number, string>> {
  const result = await rows(
    db,
    `SELECT execution_id, SUBSTRING_INDEX(worker_id, ':', 1) AS host FROM res_ticket_attempt WHERE status = 'RUNNING' AND execution_id IN (?)`,
    [executionIds],
  )
  return new Map(result.map(row => [Number(row.execution_id), String(row.host)]))
}

/**
 * 各副本持有的“刚开始的首次尝试”数量。timeout 模式下只有首次尝试会停留约 5 秒；
 * 重试会立刻拿到已建出的实例，停留只有几十毫秒，不能作为 kill 的落点。
 */
async function freshFirstAttemptsByHost(db: mysql.Connection, executionIds: number[]): Promise<Map<string, number>> {
  const result = await rows(
    db,
    `SELECT SUBSTRING_INDEX(worker_id, ':', 1) AS host, COUNT(*) AS n FROM res_ticket_attempt
      WHERE status = 'RUNNING' AND attempt_no = 1 AND execution_id IN (?)
        AND started_at >= DATE_SUB(NOW(3), INTERVAL ? SECOND)
      GROUP BY host`,
    [executionIds, FRESH_ATTEMPT_SECONDS],
  )
  return new Map(result.map(row => [String(row.host), Number(row.n)]))
}

/** 任务丢失：全局暂停队列后审批并删除任务，轮次停在 QUEUED 且队列里没有任务，达到对账最小年龄后两个副本的对账器都会扫到它 */
async function prepareLost(db: mysql.Connection, queue: ProvisionQueue, pairs: Pair[]): Promise<Batch> {
  await queue.pause()
  try {
    const lost = await submitAndApprove(db, pairs, LOST_COUNT, '多副本验证（control）任务丢失')
    for (const executionId of lost.executionIds) {
      const job = await queue.getJob(`exec-${executionId}`)
      assert(job, `队列中应有 exec-${executionId}`)
      await job.remove()
    }
    log(`任务丢失：已审批 ${LOST_COUNT} 张工单并删除它们的任务（轮次 ${lost.executionIds.join('、')}），等待对账器补投`)
    return lost
  }
  finally {
    await queue.resume()
  }
}

/**
 * 租约竞争：timeout 模式下尝试会执行约 5 秒，期间租约一直被持有。此时追加的重复任务由两个副本空闲的执行槽取走，
 * 只能在“抢占租约”这一步被拒绝。重复任务全部处理完之后立即切回 success。
 */
async function prepareContended(db: mysql.Connection, queue: ProvisionQueue, pairs: Pair[], admin: ApiClient): Promise<Batch & Pick<State, 'contended'>> {
  await setMockMode(admin, 'timeout')
  let approvedAt = 0
  let elapsed = 0
  let result: Batch & Pick<State, 'contended'>
  try {
    const batch = await submitAndApprove(db, pairs, CONTENDED_COUNT, '多副本验证（control）租约竞争')
    approvedAt = Date.now()
    let holders = new Map<number, string>()
    while (holders.size < CONTENDED_COUNT && Date.now() - approvedAt < BUSY_WAIT_MS) {
      await sleep(100)
      holders = await runningHolders(db, batch.executionIds)
    }
    assert(holders.size === CONTENDED_COUNT, `审批后 ${BUSY_WAIT_MS}ms 内 ${CONTENDED_COUNT} 个轮次都应进入执行中，实际 ${holders.size} 个`)

    const stamp = Date.now()
    const duplicates = batch.executionIds.flatMap(executionId =>
      Array.from({ length: DUPLICATES_PER_CONTENDED }, (_, index) => ({ executionId, jobId: `dup-${executionId}-${stamp}-${index}` })))
    await Promise.all(duplicates.map(({ executionId, jobId }) => queue.add(PROVISION_JOB, { executionId }, { jobId, attempts: 1, ...PROVISION_JOB_KEEP })))
    const outcomes = await waitJobsCompleted(queue, duplicates.map(item => item.jobId), 4000)
    assert(outcomes.every(outcome => outcome === 'SKIPPED'), `重复任务应全部被跳过、不调用开通接口，实际 ${outcomes.join(',')}`)
    // 重复任务处理完时原来的尝试必须仍在执行中，否则被跳过的原因可能是“轮次已结束”而不是“租约被持有”
    const stillRunning = await runningHolders(db, batch.executionIds)
    assert(stillRunning.size === CONTENDED_COUNT, `重复任务处理完时 ${CONTENDED_COUNT} 个轮次都应仍在执行中，实际 ${stillRunning.size} 个`)
    log(`租约竞争：${CONTENDED_COUNT} 个执行中的轮次各追加 ${DUPLICATES_PER_CONTENDED} 个重复任务，全部被跳过（持有租约的副本：${[...holders.entries()].map(([id, host]) => `${id}=${host}`).join('，')}）`)
    result = { ...batch, contended: batch.executionIds.map(executionId => ({ executionId, holder: holders.get(executionId) ?? '' })) }
  }
  finally {
    // 无论成败都先切回 success，避免自动尝试在 timeout 模式下耗尽
    await setMockMode(admin, 'success')
    if (approvedAt > 0)
      elapsed = Date.now() - approvedAt
  }
  obs(`租约竞争：timeout 模式自审批完成起持续 ${elapsed}ms（预算 ${TIMEOUT_MODE_BUDGET_MS}ms）`)
  assert(elapsed <= TIMEOUT_MODE_BUDGET_MS, `timeout 模式持续 ${elapsed}ms，超出预算，环境过慢，本次结果不可信`)
  return result
}

/** 等指定任务全部处理完，返回各自的处理结果 */
async function waitJobsCompleted(queue: ProvisionQueue, jobIds: string[], timeoutMs: number): Promise<unknown[]> {
  const startedAt = Date.now()
  let states: string[] = []
  while (Date.now() - startedAt < timeoutMs) {
    const jobs = await Promise.all(jobIds.map(jobId => queue.getJob(jobId)))
    states = await Promise.all(jobs.map(job => job ? job.getState() : 'missing'))
    if (states.every(state => state === 'completed'))
      return jobs.map(job => job?.returnvalue)
    await sleep(100)
  }
  throw new Error(`断言失败：${timeoutMs}ms 内 ${jobIds.length} 个重复任务应全部处理完，实际状态 ${states.join(',')}`)
}

async function prepareControl(): Promise<void> {
  const { pairs, admin } = await loginAll()
  await setMockMode(admin, 'success')
  const db = await openStackDb()
  const queue = openProvisionQueue()
  try {
    const lost = await prepareLost(db, queue, pairs)
    const contended = await prepareContended(db, queue, pairs, admin)

    const normal = await submitAndApprove(db, pairs, TICKET_COUNT, '多副本验证（control）并发审批')
    // 同一轮次再投一个不同 jobId 的任务：多数在轮次结束之后才被处理，按重复消息跳过
    await Promise.all(normal.executionIds.map(executionId =>
      queue.add(PROVISION_JOB, { executionId }, { jobId: `dup-${executionId}-${Date.now()}`, attempts: 1, ...PROVISION_JOB_KEEP })))
    log(`并发审批：已并发提交并审批 ${TICKET_COUNT} 张工单（#${normal.ticketIds[0]} 至 #${normal.ticketIds.at(-1)}），并为每个轮次追加 1 个重复任务`)

    await writeFile(STATE_PATH, JSON.stringify({
      ticketIds: [...lost.ticketIds, ...contended.ticketIds, ...normal.ticketIds],
      executionIds: [...lost.executionIds, ...contended.executionIds, ...normal.executionIds],
      lostExecutionIds: lost.executionIds,
      contended: contended.contended,
    } satisfies State))
  }
  finally {
    await queue.close()
    await db.end()
  }
}

async function prepareKill(delayMs: number): Promise<void> {
  assert(Number.isFinite(delayMs) && delayMs >= 0 && delayMs < TIMEOUT_MODE_BUDGET_MS, `kill 延迟应在 0 到 ${TIMEOUT_MODE_BUDGET_MS}ms 之间，实际 ${delayMs}`)
  await rm(KILLED_MARKER_PATH, { force: true })
  const { pairs, admin } = await loginAll()
  const db = await openStackDb()
  let voided: string | null = null
  try {
    await setMockMode(admin, 'timeout')
    let approvedAt = 0
    try {
      const batch = await submitAndApprove(db, pairs, KILL_TICKET_COUNT, '多副本验证（kill）')
      approvedAt = Date.now()
      await writeFile(STATE_PATH, JSON.stringify({ ...batch, lostExecutionIds: [], contended: [] } satisfies State))
      log(`已并发提交并审批 ${KILL_TICKET_COUNT} 张工单（#${batch.ticketIds[0]} 至 #${batch.ticketIds.at(-1)}），模拟云为 timeout 模式`)

      // 先等到本轮指定的 kill 时机，再等某个副本手里有刚开始的首次尝试，选持有最多的一个交给宿主脚本杀掉
      await sleep(Math.max(0, delayMs - (Date.now() - approvedAt)))
      let byHost = new Map<string, number>()
      while (byHost.size === 0 && Date.now() - approvedAt < delayMs + BUSY_WAIT_MS) {
        await sleep(100)
        byHost = await freshFirstAttemptsByHost(db, batch.executionIds)
      }
      const [killHost, held] = [...byHost.entries()].sort((a, b) => b[1] - a[1])[0] ?? ['', 0]
      if (killHost) {
        obs(`审批后 ${Date.now() - approvedAt}ms：各副本持有的刚开始的首次尝试 ${[...byHost.entries()].map(([host, n]) => `${host}=${n}`).join('，')}`)
        log(`选择持有 ${held} 条的副本 ${killHost}，等待宿主脚本执行 kill -9`)
        console.log(`KILL_HOST=${killHost}`)
        // 保持 timeout 模式直到宿主脚本确认已杀掉副本
        while (!(await exists(KILLED_MARKER_PATH)) && Date.now() - approvedAt < TIMEOUT_MODE_BUDGET_MS)
          await sleep(100)
      }
      if (!killHost) {
        voided = `审批后 ${delayMs + BUSY_WAIT_MS}ms 内没有等到刚开始的首次尝试`
      }
      else if (!(await exists(KILLED_MARKER_PATH))) {
        voided = `审批后 ${TIMEOUT_MODE_BUDGET_MS}ms 内没有等到宿主脚本的 kill 标记`
      }
      else {
        const orphaned = await rows(db, `SELECT attempt_no, COUNT(*) AS n FROM res_ticket_attempt WHERE status = 'RUNNING' AND execution_id IN (?) AND worker_id LIKE ? GROUP BY attempt_no ORDER BY attempt_no`, [batch.executionIds, `${killHost}:%`])
        const executions = await rows(db, 'SELECT status, COUNT(*) AS n FROM res_ticket_execution WHERE id IN (?) GROUP BY status ORDER BY status', [batch.executionIds])
        if (orphaned.length === 0)
          voided = `被杀副本 ${killHost} 当时没有持有执行中的尝试`
        else
          obs(`kill 之后：副本 ${killHost} 遗留执行中的尝试 ${orphaned.map(row => `第 ${row.attempt_no} 次尝试 ${row.n} 条`).join('，')}；此刻各轮次状态 ${executions.map(row => `${row.status}=${row.n}`).join('，')}`)
      }
    }
    finally {
      // 无论成败都先切回 success，避免自动尝试在 timeout 模式下耗尽
      await setMockMode(admin, 'success')
      if (approvedAt > 0) {
        const elapsed = Date.now() - approvedAt
        obs(`timeout 模式自审批完成起持续 ${elapsed}ms（预算 ${TIMEOUT_MODE_BUDGET_MS}ms）`)
        if (!voided && elapsed > TIMEOUT_MODE_BUDGET_MS)
          voided = `切回 success 时已超出 timeout 模式的时间预算（${elapsed}ms）`
      }
    }
  }
  finally {
    await db.end()
  }
  if (voided) {
    log(`本次实验作废：${voided}`)
    await closeApiClients()
    process.exit(VOID_EXIT_CODE)
  }
}

async function waitConverged(db: mysql.Connection, ticketIds: number[]): Promise<void> {
  const startedAt = Date.now()
  let statuses = new Map<string, number>()
  while (Date.now() - startedAt < CONVERGE_TIMEOUT_MS) {
    const result = await rows(db, 'SELECT status, COUNT(*) AS n FROM res_ticket WHERE id IN (?) GROUP BY status', [ticketIds])
    statuses = new Map(result.map(row => [String(row.status), Number(row.n)]))
    if (!statuses.has('PROVISIONING'))
      break
    await sleep(500)
  }
  obs(`${Date.now() - startedAt}ms 后工单状态：${[...statuses.entries()].map(([status, n]) => `${status}=${n}`).join('，')}`)
  assert(statuses.size === 1 && statuses.get('PROVISIONED') === ticketIds.length, `全部 ${ticketIds.length} 张工单应已开通`)
}

/** control：从宿主脚本收集的 worker 日志里核对租约竞争——每个被竞争的轮次都有跳过记录，且至少一次来自持有租约之外的副本 */
async function assertLeaseContention(contended: State['contended']): Promise<void> {
  assert(await exists(WORKER_LOG_PATH), `缺少 ${WORKER_LOG_PATH}（应由宿主脚本在 verify control 之前收集）`)
  const holderOf = new Map(contended.map(item => [item.executionId, item.holder]))
  const skipsByExecution = new Map<number, string[]>()
  let duplicateSkips = 0
  for (const line of (await readFile(WORKER_LOG_PATH, 'utf8')).split('\n')) {
    const host = line.slice(0, line.indexOf(' '))
    const executionId = Number(LEASE_SKIP_LOG.exec(line)?.[1])
    if (holderOf.has(executionId))
      skipsByExecution.set(executionId, [...(skipsByExecution.get(executionId) ?? []), host])
    else if (DUPLICATE_SKIP_LOG.test(line))
      duplicateSkips += 1
  }
  const total = [...skipsByExecution.values()].reduce((sum, hosts) => sum + hosts.length, 0)
  const crossReplica = [...skipsByExecution.entries()].reduce((sum, [executionId, hosts]) => sum + hosts.filter(host => host !== holderOf.get(executionId)).length, 0)
  obs(`租约竞争：${contended.length} 个轮次在 worker 日志里共有 ${total} 条“租约仍由其他执行者持有”的跳过记录，其中 ${crossReplica} 条来自持有租约之外的副本；另有 ${duplicateSkips} 条“重复消息”跳过记录`)
  assert(contended.every(item => (skipsByExecution.get(item.executionId)?.length ?? 0) >= 1), `每个被竞争的轮次都应有租约跳过记录，实际 ${contended.map(item => `${item.executionId}×${skipsByExecution.get(item.executionId)?.length ?? 0}`).join('，')}`)
  assert(crossReplica >= 1, '至少应有一次租约竞争发生在两个副本之间（跳过记录来自持有租约之外的副本）')
}

async function verify(mode: Mode, killedHost?: string): Promise<void> {
  const { ticketIds, executionIds, lostExecutionIds, contended } = await loadState()
  const db = await openStackDb()
  try {
    await waitConverged(db, ticketIds)

    const instances = await rows(db, 'SELECT idempotency_key, COUNT(*) AS n FROM mock_cloud_instance WHERE idempotency_key IN (?) GROUP BY idempotency_key', [ticketIds.map(id => `ticket-${id}`)])
    assert(instances.length === ticketIds.length && instances.every(row => Number(row.n) === 1), `每张工单应恰好一台实例，实际 ${instances.length} 个幂等键、共 ${instances.reduce((sum, row) => sum + Number(row.n), 0)} 台`)
    if (mode === 'void') {
      log(`作废的一轮也已收敛：${ticketIds.length} 张工单各 1 台实例`)
      return
    }

    assert(await count(db, `SELECT COUNT(*) AS n FROM res_ticket_execution WHERE id IN (?) AND status = 'SUCCEEDED' AND lease_owner IS NULL AND lease_until IS NULL`, [executionIds]) === executionIds.length, '每个轮次应已成功且租约已释放')

    const attempts = await rows(db, `SELECT ticket_id, SUM(status = 'SUCCEEDED') AS succeeded, SUM(status = 'RUNNING') AS running FROM res_ticket_attempt WHERE ticket_id IN (?) GROUP BY ticket_id`, [ticketIds])
    assert(attempts.length === ticketIds.length && attempts.every(row => Number(row.succeeded) === 1 && Number(row.running) === 0), '每张工单应恰好一条成功尝试，且没有残留的执行中尝试')
    const byStatus = await rows(db, 'SELECT status, COUNT(*) AS n FROM res_ticket_attempt WHERE ticket_id IN (?) GROUP BY status ORDER BY status', [ticketIds])
    const byHost = await rows(db, `SELECT SUBSTRING_INDEX(worker_id, ':', 1) AS host, COUNT(*) AS n FROM res_ticket_attempt WHERE ticket_id IN (?) GROUP BY host ORDER BY host`, [ticketIds])
    obs(`尝试记录 ${byStatus.map(row => `${row.status}=${row.n}`).join('，')}；各副本的尝试数 ${byHost.map(row => `${row.host}=${row.n}`).join('，')}`)
    assert(byHost.length >= 2, `两个副本都应处理过任务，实际只有 ${byHost.map(row => row.host).join('、')}`)

    const provisioned = await rows(db, `SELECT ticket_id, COUNT(*) AS n FROM res_ticket_event WHERE ticket_id IN (?) AND event_type = 'PROVISIONED' GROUP BY ticket_id`, [ticketIds])
    assert(provisioned.length === ticketIds.length && provisioned.every(row => Number(row.n) === 1), '每张工单应恰好一条开通事件')

    const requeued = new Map((await rows(db, `SELECT execution_id, COUNT(*) AS n FROM res_ticket_event WHERE ticket_id IN (?) AND event_type = 'EXECUTION_REQUEUED' GROUP BY execution_id`, [ticketIds]))
      .map(row => [Number(row.execution_id), Number(row.n)]))
    assert([...requeued.values()].every(n => n === 1), `同一轮次不应被重复补投，实际 ${[...requeued.entries()].map(([id, n]) => `${id}×${n}`).join('，')}`)
    assert(lostExecutionIds.every(id => requeued.get(id) === 1), `任务丢失的 ${lostExecutionIds.length} 个轮次应各被对账器补投恰好一次，实际 ${lostExecutionIds.map(id => `${id}×${requeued.get(id) ?? 0}`).join('，')}`)
    obs(`由对账器补投的轮次 ${requeued.size} 个，其中任务丢失的 ${lostExecutionIds.length} 个`)

    if (mode === 'control')
      await assertLeaseContention(contended)

    if (mode === 'kill') {
      assert(killedHost, 'kill 组需要被杀副本的主机名')
      const interrupted = await count(db, `SELECT COUNT(*) AS n FROM res_ticket_attempt WHERE ticket_id IN (?) AND worker_id LIKE ? AND status = 'INTERRUPTED'`, [ticketIds, `${killedHost}:%`])
      assert(interrupted >= 1, `被杀副本 ${killedHost} 遗留的尝试应被标记为中断`)
      obs(`被杀副本 ${killedHost} 的 ${interrupted} 条尝试被标记为 INTERRUPTED`)
    }
  }
  finally {
    await db.end()
  }

  // 重复任务与被接手的任务处理完后，队列不应有等待、执行中或延迟的残留
  const queue = openProvisionQueue()
  try {
    const startedAt = Date.now()
    let counts = await queue.getJobCounts()
    while (counts.waiting + counts.active + counts.delayed > 0 && Date.now() - startedAt < 30_000) {
      await sleep(500)
      counts = await queue.getJobCounts()
    }
    assert(counts.waiting + counts.active + counts.delayed === 0, `队列不应有残留任务，实际 waiting=${counts.waiting} active=${counts.active} delayed=${counts.delayed}`)
  }
  finally {
    await queue.close()
  }
  await assertWorkerCount(mode === 'kill' ? 1 : 2)
  log(`${mode === 'kill' ? 'kill 组' : '对照组'}通过：${ticketIds.length} 张工单各 1 台实例、1 条成功尝试`)
}

async function reset(): Promise<void> {
  const queue = openProvisionQueue()
  try {
    await queue.resume()
  }
  finally {
    await queue.close()
  }
  await setMockMode(await ApiClient.login('admin', 'a123456'), 'success')
}

async function main(): Promise<void> {
  const [phase, first, second] = process.argv.slice(2)
  switch (phase) {
    case 'assert-worker-count':
      return assertWorkerCount(Number(first))
    case 'prepare':
      assert(first === 'control' || first === 'kill', `未知模式：${first ?? '（空）'}`)
      return first === 'control' ? prepareControl() : prepareKill(Number(second ?? 0))
    case 'verify':
      assert(first === 'control' || first === 'kill' || first === 'void', `未知模式：${first ?? '（空）'}`)
      return verify(first, second)
    case 'reset':
      return reset()
    default:
      throw new Error(`未知阶段：${phase ?? '（空）'}`)
  }
}

main()
  .then(async () => {
    await closeApiClients()
    process.exit(0)
  })
  .catch(async (error) => {
    console.error(`[multi-worker] ${(error as Error).message}`)
    await closeApiClients()
    process.exit(1)
  })
