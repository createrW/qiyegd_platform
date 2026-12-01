/**
 * 资源工单常量：开通队列契约（KTD6，接口契约“开通队列 job”）与 Redis 键。
 */

/** bull 队列名；与上游 system:sys-task 队列完全独立 */
export const PROVISION_QUEUE = 'res-provision'

/** 默认 Redis 前缀；可用 RES_QUEUE_PREFIX 覆盖（集成测试使用独立前缀） */
export const DEFAULT_PROVISION_QUEUE_PREFIX = 'res:provision'

/** job 名必须作为 queue.add 的第一个参数，处理器按名订阅 */
export const PROVISION_JOB = 'provision'

export interface ProvisionJobData {
  executionId: number
}

/**
 * jobId 使用非纯数字、无冒号的稳定串（上游 task.util.ts 注释：纯数字会与 bull 自增 id 撞 key，
 * 冒号会被 repeat key 拆段）。同一执行轮次重复投递时 bull 返回原 job（addJob-6.lua 已核实）。
 */
export function provisionJobId(executionId: number): string {
  return `exec-${executionId}`
}

/** 历史 job 保留数量：排障以数据库中的执行尝试为准，bull 只保留近期记录 */
export const PROVISION_JOB_KEEP = { removeOnComplete: 200, removeOnFail: 500 } as const

/** 调用开通接口的幂等键：按工单而非轮次，保证一张工单至多一台实例（KTD10） */
export function provisionIdempotencyKey(ticketId: number): string {
  return `ticket-${ticketId}`
}

/** worker 在线心跳：带过期时间的在线键 + 保留 24 小时的最近心跳时间（U9） */
export const WORKER_HEARTBEAT_KEY_PREFIX = 'res:worker:heartbeat:'
export const WORKER_LAST_SEEN_KEY = 'res:worker:last-seen'
export const WORKER_LAST_SEEN_TTL_SECONDS = 24 * 60 * 60

/** worker 快照（计划 003 KTD11）：每次心跳写入的 JSON，含队列深度与对账统计，过期时间与心跳相同 */
export const WORKER_SNAPSHOT_KEY_PREFIX = 'res:worker:snapshot:'

/** worker 进程标识（主机名:pid:启动随机串）的注入令牌；只用于尝试记录与心跳，不作为租约持有者 */
export const WORKER_ID = Symbol('RES_WORKER_ID')

/** 单个 worker 默认并行处理的开通 job 数 */
export const DEFAULT_WORKER_CONCURRENCY = 4

const rawWorkerConcurrency = Number(process.env.RES_WORKER_CONCURRENCY)

/** 单个 worker 并行处理的开通 job 数（供 @Process 装饰器使用，合法正整数环境变量优先） */
export const PROVISION_CONCURRENCY = Number.isInteger(rawWorkerConcurrency) && rawWorkerConcurrency > 0
  ? rawWorkerConcurrency
  : DEFAULT_WORKER_CONCURRENCY
