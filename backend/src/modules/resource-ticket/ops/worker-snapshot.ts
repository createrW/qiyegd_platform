import type { LatencySummary, ProvisionAttemptMetric } from '../observability/res-metrics.service'
import type { ReconcileScanStats } from '../worker/provision-reconciler.service'

/** 开通队列各状态的 job 数（bull getJobCounts 的子集） */
export interface QueueDepth {
  waiting: number
  active: number
  delayed: number
  failed: number
}

/** worker 心跳附带的低基数开通与对账指标汇总（可选兼容扩展） */
export interface WorkerMetricsSummary {
  provisionAttemptsTotal: ProvisionAttemptMetric[]
  ssrfBlockedTotal: number
  reconcileScansTotal: number
  provisionLatencyMs: LatencySummary
}

/**
 * worker 快照（计划 003 KTD11）：worker 每次心跳写入 `res:worker:snapshot:<WORKER_ID>`，过期时间与心跳相同；
 * api 的运维概览读取它，不必直连 worker。只含计数、时间与 worker 标识。
 */
export interface WorkerSnapshot {
  workerId: string
  /** 快照写入时间（worker 的时钟） */
  at: string
  /** 读取队列计数失败或超时时为 null，心跳照常写入 */
  queue: QueueDepth | null
  reconcile: { last: ReconcileScanStats | null, lastSuccessful: ReconcileScanStats | null }
  /** 最近开通延迟与计数汇总（可选兼容扩展字段） */
  metrics?: WorkerMetricsSummary
}
