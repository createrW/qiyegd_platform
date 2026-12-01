import type { OpsSummary } from '../ops/ops-summary.service'
import type { WorkerMetricsSummary } from '../ops/worker-snapshot'
import { CallHandler, ExecutionContext, Injectable, NestInterceptor, Optional } from '@nestjs/common'
import { Observable } from 'rxjs'

import { TicketStatus } from '../domain/ticket-status'

export type ProvisionMetricOutcome = 'SUCCEEDED' | 'FAILED' | 'ABANDONED' | 'SKIPPED'

export type ProvisionMetricErrorCode =
  | 'NONE'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_UNAVAILABLE'
  | 'PROVIDER_REJECTED'
  | 'PROVIDER_CONFIG'
  | 'OTHER'

const KNOWN_ERROR_CODES = new Set<string>([
  'PROVIDER_TIMEOUT',
  'PROVIDER_UNAVAILABLE',
  'PROVIDER_REJECTED',
  'PROVIDER_CONFIG',
])

const DEFAULT_LATENCY_WINDOW_SIZE = 256

export interface ProvisionAttemptMetric {
  outcome: ProvisionMetricOutcome
  errorCode: ProvisionMetricErrorCode
  count: number
}

export interface LatencySummary {
  sampleCount: number
  windowSize: number
  p50Ms: number | null
  p95Ms: number | null
  p99Ms: number | null
}

export interface ProcessResourceMetrics {
  rssBytes: number
  heapUsedBytes: number
  uptimeSeconds: number
}

export interface ResMetricsSnapshot {
  requestsTotal: number
  provisionAttemptsTotal: ProvisionAttemptMetric[]
  ssrfBlockedTotal: number
  quotaRejectedTotal: number
  reconcileScansTotal: number
  provisionLatencyMs: LatencySummary
  process: ProcessResourceMetrics
}

export interface OpsMetrics {
  generatedAt: string
  api: ResMetricsSnapshot
  tickets: Record<TicketStatus, number>
  redisAvailable: boolean
  workers: OpsSummary['workers']
}

function normalizeErrorCode(errorCode?: string | null): ProvisionMetricErrorCode {
  if (!errorCode)
    return 'NONE'
  return KNOWN_ERROR_CODES.has(errorCode) ? (errorCode as ProvisionMetricErrorCode) : 'OTHER'
}

function percentile(sorted: number[], ratio: number): number | null {
  if (sorted.length === 0)
    return null
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(ratio * sorted.length) - 1))
  return sorted[index]
}

/**
 * 严格低基数可观测指标服务（Phase 2）：
 * - 仅保留有限枚举维度，绝不把 ticketId、userId、URL、错误信息原文等高基数或敏感字段放入标签；
 * - 耗时分位采用固定容量环形窗口，内存占用 O(1) 有界。
 */
@Injectable()
export class ResMetricsService {
  private readonly ring: number[] = []
  private maxWindowSize: number
  private ringCursor = 0
  private latencySampleCount = 0

  private requestsTotal = 0
  private ssrfBlockedTotal = 0
  private quotaRejectedTotal = 0
  private reconcileScansTotal = 0
  private readonly attempts = new Map<string, ProvisionAttemptMetric>()

  constructor() {
    this.maxWindowSize = DEFAULT_LATENCY_WINDOW_SIZE
  }

  /** 仅供测试构造自定义环形窗口容量 */
  static withWindowSize(windowSize: number): ResMetricsService {
    const instance = new ResMetricsService()
    instance.maxWindowSize = Math.max(1, Math.trunc(windowSize))
    return instance
  }

  recordRequest(): void {
    this.requestsTotal += 1
  }

  recordProvisionAttempt(outcome: ProvisionMetricOutcome, errorCode?: string | null, durationMs?: number): void {
    const normalized = normalizeErrorCode(errorCode)
    const key = `${outcome}:${normalized}`
    const existing = this.attempts.get(key)
    if (existing) {
      existing.count += 1
    }
    else {
      this.attempts.set(key, { outcome, errorCode: normalized, count: 1 })
    }
    if (durationMs !== undefined)
      this.recordProvisionDuration(durationMs)
  }

  recordProvisionDuration(durationMs: number): void {
    if (typeof durationMs !== 'number' || !Number.isFinite(durationMs))
      return
    const ms = Math.max(0, Math.round(durationMs))
    this.latencySampleCount += 1
    if (this.ring.length < this.maxWindowSize) {
      this.ring.push(ms)
      return
    }
    this.ring[this.ringCursor] = ms
    this.ringCursor = (this.ringCursor + 1) % this.maxWindowSize
  }

  recordSsrfBlocked(): void {
    this.ssrfBlockedTotal += 1
  }

  recordQuotaRejected(): void {
    this.quotaRejectedTotal += 1
  }

  recordReconcileScan(): void {
    this.reconcileScansTotal += 1
  }

  latencySummary(): LatencySummary {
    const sorted = [...this.ring].sort((a, b) => a - b)
    return {
      sampleCount: this.latencySampleCount,
      windowSize: sorted.length,
      p50Ms: percentile(sorted, 0.5),
      p95Ms: percentile(sorted, 0.95),
      p99Ms: percentile(sorted, 0.99),
    }
  }

  snapshot(): ResMetricsSnapshot {
    const mem = process.memoryUsage()
    const provisionAttemptsTotal = [...this.attempts.values()]
      .sort((a, b) => a.outcome.localeCompare(b.outcome) || a.errorCode.localeCompare(b.errorCode))
      .map(item => ({ ...item }))

    return {
      requestsTotal: this.requestsTotal,
      provisionAttemptsTotal,
      ssrfBlockedTotal: this.ssrfBlockedTotal,
      quotaRejectedTotal: this.quotaRejectedTotal,
      reconcileScansTotal: this.reconcileScansTotal,
      provisionLatencyMs: this.latencySummary(),
      process: {
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        uptimeSeconds: Math.floor(process.uptime()),
      },
    }
  }

  workerSummary(): WorkerMetricsSummary {
    const snap = this.snapshot()
    return {
      provisionAttemptsTotal: snap.provisionAttemptsTotal,
      ssrfBlockedTotal: snap.ssrfBlockedTotal,
      reconcileScansTotal: snap.reconcileScansTotal,
      provisionLatencyMs: snap.provisionLatencyMs,
    }
  }

  toOpsMetrics(summary: OpsSummary): OpsMetrics {
    return {
      generatedAt: summary.generatedAt,
      api: this.snapshot(),
      tickets: summary.tickets,
      redisAvailable: summary.redisAvailable,
      workers: summary.workers,
    }
  }
}

/** 统计工单与运维控制器请求数；未注入 ResMetricsService 时安全跳过 */
@Injectable()
export class ResMetricsInterceptor implements NestInterceptor {
  constructor(@Optional() private readonly metrics?: ResMetricsService) {}

  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    this.metrics?.recordRequest()
    return next.handle()
  }
}
