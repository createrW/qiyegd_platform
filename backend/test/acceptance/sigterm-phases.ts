/**
 * worker SIGTERM 实验（计划 003 U12，KTD13）的分阶段步骤：由宿主脚本 `scripts/devenv.sh sigterm-test` 在 dev 容器内按阶段调用，
 * 向 worker 发信号、停止与启动由宿主脚本完成。每个阶段失败时以非零码退出；`[obs]` 行只记录、不设阈值。
 *
 *   assert-online                       轮询 /meta 直到执行器在线
 *   prepare                             timeout 模式下提交并同意，等到尝试进入执行中，输出 TICKET_ID 与 WORKER_ID
 *   assert-heartbeat-gone <workerId>    断言该 worker 的在线心跳键已被删除（优雅关闭会删；被强杀时要等 15 秒过期）
 *   observe-heartbeat <workerId>        只记录该 worker 的在线心跳键是否还在（强杀场景用）
 *   verify <graceful|forced> <ticketId> 等待开通完成、模拟云实例为 1；graceful 断言没有被中断的尝试，forced 断言有
 *   reset                               复位模拟云模式为 success 并恢复开通队列（幂等，供宿主脚本退出时调用）
 */
import Redis from 'ioredis'

import { WORKER_HEARTBEAT_KEY_PREFIX } from '~/modules/resource-ticket/resource-ticket.constants'

import { ApiClient, ticketBody, waitForTicket } from '../support/api-client'
import { mockCounts, openStackDb, setMockMode } from '../support/mock-mode'
import { assert, phaseLogger, resetStack, runPhases, waitForWorker } from '../support/phase-helpers'

const { log, obs } = phaseLogger('sigterm')

async function clients() {
  const [employee, manager, admin] = await Promise.all([
    ApiClient.login('a_emp1'),
    ApiClient.login('a_mgr'),
    ApiClient.login('admin', 'a123456'),
  ])
  return { employee, manager, admin }
}

/** 与 api / worker 相同的 Redis 库 */
function openStackRedis(): Redis {
  return new Redis({
    host: process.env.QY_REDIS_HOST || 'redis',
    port: Number(process.env.QY_REDIS_PORT || 6379),
    password: process.env.QY_REDIS_PASSWORD,
    db: Number(process.env.ACCEPTANCE_REDIS_DB || 0),
  })
}

async function heartbeatTtl(workerId: string): Promise<number> {
  const redis = openStackRedis()
  try {
    return await redis.ttl(`${WORKER_HEARTBEAT_KEY_PREFIX}${workerId}`)
  }
  finally {
    redis.disconnect()
  }
}

async function assertOnline(): Promise<void> {
  const worker = await waitForWorker((await clients()).employee, current => Boolean(current?.online), 60_000)
  assert(worker?.online, `执行器应在线，实际 ${JSON.stringify(worker)}`)
  log(`/meta 报告执行器在线（在线数 ${worker.workers}）`)
}

async function prepare(): Promise<void> {
  const { employee, manager, admin } = await clients()
  // timeout 模式：开通调用 5 秒后超时，模拟云 6.5 秒后仍会建好实例，便于让信号落在尝试进行中
  await setMockMode(admin, 'timeout')
  const ticket = (await employee.post('/res/tickets', ticketBody('SIGTERM 实验：开通进行中停止 worker'))).data.ticket
  assert((await manager.post(`/res/tickets/${ticket.id}/approve`, { version: ticket.version })).code === 200, '同意失败')
  const detail = await waitForTicket(employee, ticket.id, d => d.executions[0]?.attempts.some((attempt: any) => attempt.status === 'RUNNING'), 15_000, 300)
  const running = detail.executions[0].attempts.find((attempt: any) => attempt.status === 'RUNNING')
  log(`工单 ${ticket.id} 第 ${running.attemptNo} 次尝试执行中（执行者 ${running.workerId}）`)
  console.log(`TICKET_ID=${ticket.id}`)
  console.log(`WORKER_ID=${running.workerId}`)
}

async function assertHeartbeatGone(workerId: string): Promise<void> {
  // TTL 为 -2 表示键不存在；被强杀而未删除的键会剩下最多 15 秒
  const ttl = await heartbeatTtl(workerId)
  assert(ttl === -2, `worker ${workerId} 的在线心跳键应已被删除，实际 TTL ${ttl}s`)
  log(`worker ${workerId} 的在线心跳键已删除（优雅关闭时由心跳服务删除，页面立即显示离线）`)
}

async function observeHeartbeat(workerId: string): Promise<void> {
  const ttl = await heartbeatTtl(workerId)
  obs(ttl === -2 ? `worker ${workerId} 的在线心跳键已不存在` : `worker ${workerId} 的在线心跳键仍在，剩余 ${ttl}s 后过期`)
}

async function verify(mode: string, ticketId: number): Promise<void> {
  assert(mode === 'graceful' || mode === 'forced', `未知场景：${mode}`)
  const { employee, admin } = await clients()
  const db = await openStackDb()
  try {
    const startedAt = Date.now()
    const detail = await waitForTicket(employee, ticketId, ['PROVISIONED', 'PROVISION_FAILED'], 90_000, 500)
    assert(detail.ticket.status === 'PROVISIONED', `工单应已开通，实际 ${detail.ticket.status}`)
    const attempts = detail.executions.flatMap((round: any) => round.attempts)
    log(`尝试记录：${attempts.map((attempt: any) => `#${attempt.attemptNo} ${attempt.status}${attempt.errorCode ? ` ${attempt.errorCode}` : ''}（${attempt.workerId}）`).join(' | ')}`)
    const interrupted = attempts.filter((attempt: any) => attempt.status === 'INTERRUPTED')
    if (mode === 'graceful')
      assert(interrupted.length === 0, `优雅关闭时进行中的尝试应在宽限期内结束，不应被标记为中断，实际中断 ${interrupted.length} 次`)
    else
      assert(interrupted.length >= 1, '被强杀的尝试应在租约过期后被标记为中断')
    const counts = await mockCounts(db, ticketId)
    log(`模拟云：实例 ${counts.instances} 台，请求结果 ${counts.outcomes.join(' > ')}`)
    assert(counts.instances === 1, `模拟云实例应为 1，实际 ${counts.instances}`)
    log(`事件：${detail.events.map((event: any) => event.eventType).join(' > ')}`)
    obs(`worker 重新启动后 ${Date.now() - startedAt}ms 内观察到已开通`)
  }
  finally {
    await setMockMode(admin, 'success')
    await db.end()
  }
}

async function main(): Promise<void> {
  const [phase, ...args] = process.argv.slice(2)
  switch (phase) {
    case 'assert-online':
      return assertOnline()
    case 'prepare':
      return prepare()
    case 'assert-heartbeat-gone':
      return assertHeartbeatGone(args[0])
    case 'observe-heartbeat':
      return observeHeartbeat(args[0])
    case 'verify':
      return verify(args[0], Number(args[1]))
    case 'reset':
      return resetStack()
    default:
      throw new Error(`未知阶段：${phase ?? '（空）'}`)
  }
}

runPhases('sigterm', main)
