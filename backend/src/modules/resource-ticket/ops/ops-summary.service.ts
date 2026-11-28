import { Inject, Injectable } from '@nestjs/common'
import { InjectEntityManager } from '@nestjs/typeorm'
import { EntityManager } from 'typeorm'

import { BusinessException } from '~/common/exceptions/biz.exception'
import { ErrorEnum } from '~/constants/error-code.constant'

import { DataScope, resolveScope, TicketActor } from '../domain/ticket-scope'
import { ExecutionStatus, TicketStatus } from '../domain/ticket-status'
import { errorClassOf, ResLog } from '../observability/res-log'
import { RES_TICKET_CONFIG, ResTicketConfig } from '../resource-ticket.config'
import { WorkerStatusService } from '../services/worker-status.service'
import { QueueDepth, WorkerSnapshot } from './worker-snapshot'

/** 被暂停对账的轮次最多列出的条数 */
export const QUARANTINED_LIST_LIMIT = 20

/** 近期失败轮次的统计窗口（分钟） */
export const RECENT_FAILURE_WINDOW_MINUTES = 15

const ACTIVE_STATUSES = [ExecutionStatus.QUEUED, ExecutionStatus.RUNNING, ExecutionStatus.RETRY_WAIT] as const

export interface OpsSummary {
  /** 数据库当前时间，所有时长都按它计算 */
  generatedAt: string
  /** 各状态的工单数（没有工单的状态为 0） */
  tickets: Record<TicketStatus, number>
  approval: { pending: number, oldestWaitingSeconds: number | null }
  executions: {
    /** 各活动状态的轮次数，以及其中最久的一轮自入队起已过去的秒数 */
    active: { status: ExecutionStatus, count: number, oldestSeconds: number | null }[]
    failedRecently: { windowMinutes: number, count: number }
    /** 对账连续失败达到上限、已暂停对账的活动轮次（计划 003 KTD8） */
    quarantined: { total: number, items: { executionId: number, ticketId: number, status: ExecutionStatus, reconcileFailures: number }[] }
  }
  expiry: { warningDays: number, expiringSoon: number, expired: number }
  /** Redis 部分读取失败或超时时为 false，workers 为 null，数据库部分照常返回 */
  redisAvailable: boolean
  workers: {
    online: number
    lastSeenAt: string | null
    /** 各 worker 快照中的最大值；没有快照或快照都没有队列计数时为 null */
    queueDepth: QueueDepth | null
    lastSuccessfulReconcileAt: string | null
    snapshots: WorkerSnapshot[]
  } | null
}

type Row = Record<string, unknown>

const toInt = (value: unknown): number => Number(value ?? 0)
const toSecondsOrNull = (value: unknown): number | null => (value === null || value === undefined ? null : Math.max(0, Number(value)))

/**
 * 运维概览（计划 003 KTD11）：值班时不查库就能回答“开通现在健康吗、哪里卡住了”。
 * 只放行数据范围为全部的角色（管理员、审计员），其余返回 2004；只返回计数、时长与编号，不含申请人、用途说明与错误原文。
 * 数据库部分与 Redis 部分分开读取，Redis 部分失败时仍返回数据库部分。时长一律按数据库时钟计算。
 */
@Injectable()
export class OpsSummaryService {
  private readonly log = new ResLog(OpsSummaryService.name)

  constructor(
    @InjectEntityManager() private readonly em: EntityManager,
    private readonly workers: WorkerStatusService,
    @Inject(RES_TICKET_CONFIG) private readonly config: ResTicketConfig,
  ) {}

  async summary(actor: TicketActor): Promise<OpsSummary> {
    if (resolveScope(actor.roles) !== DataScope.ALL)
      throw new BusinessException(ErrorEnum.TICKET_ACTION_FORBIDDEN)
    const [database, workers] = await Promise.all([this.databasePart(), this.redisPart()])
    return { ...database, redisAvailable: workers !== null, workers }
  }

  private async databasePart(): Promise<Omit<OpsSummary, 'redisAvailable' | 'workers'>> {
    const [nowRows, statusRows, pendingRows, activeRows, failedRows, quarantinedRows, quarantinedTotalRows, expiryRows] = await Promise.all([
      this.em.query('SELECT NOW(3) AS now') as Promise<Row[]>,
      this.em.query('SELECT status, COUNT(*) AS n FROM res_ticket GROUP BY status') as Promise<Row[]>,
      this.em.query(
        'SELECT COUNT(*) AS n, TIMESTAMPDIFF(SECOND, MIN(submitted_at), NOW(3)) AS oldest FROM res_ticket WHERE status = ?',
        [TicketStatus.PENDING_APPROVAL],
      ) as Promise<Row[]>,
      this.em.query(
        'SELECT status, COUNT(*) AS n, TIMESTAMPDIFF(SECOND, MIN(queued_at), NOW(3)) AS oldest FROM res_ticket_execution WHERE status IN (?) GROUP BY status',
        [ACTIVE_STATUSES],
      ) as Promise<Row[]>,
      this.em.query(
        'SELECT COUNT(*) AS n FROM res_ticket_execution WHERE status = ? AND finished_at >= DATE_SUB(NOW(3), INTERVAL ? MINUTE)',
        [ExecutionStatus.FAILED, RECENT_FAILURE_WINDOW_MINUTES],
      ) as Promise<Row[]>,
      this.em.query(
        'SELECT id, ticket_id, status, reconcile_failures FROM res_ticket_execution WHERE status IN (?) AND reconcile_failures >= ? ORDER BY id LIMIT ?',
        [ACTIVE_STATUSES, this.config.reconcileFailureLimit, QUARANTINED_LIST_LIMIT],
      ) as Promise<Row[]>,
      this.em.query(
        'SELECT COUNT(*) AS n FROM res_ticket_execution WHERE status IN (?) AND reconcile_failures >= ?',
        [ACTIVE_STATUSES, this.config.reconcileFailureLimit],
      ) as Promise<Row[]>,
      this.em.query(
        'SELECT COALESCE(SUM(expires_at > NOW(3) AND expires_at <= DATE_ADD(NOW(3), INTERVAL ? DAY)), 0) AS soon, '
        + 'COALESCE(SUM(expires_at <= NOW(3)), 0) AS expired FROM res_ticket WHERE status = ? AND expires_at IS NOT NULL',
        [this.config.expiryWarningDays, TicketStatus.PROVISIONED],
      ) as Promise<Row[]>,
    ])

    const tickets = Object.fromEntries(Object.values(TicketStatus).map(status => [status, 0])) as Record<TicketStatus, number>
    for (const row of statusRows) {
      if ((row.status as string) in tickets)
        tickets[row.status as TicketStatus] = toInt(row.n)
    }
    const activeByStatus = new Map(activeRows.map(row => [row.status as ExecutionStatus, row]))

    return {
      generatedAt: new Date(nowRows[0].now as string | Date).toISOString(),
      tickets,
      approval: { pending: toInt(pendingRows[0]?.n), oldestWaitingSeconds: toSecondsOrNull(pendingRows[0]?.oldest) },
      executions: {
        active: ACTIVE_STATUSES.map(status => ({
          status,
          count: toInt(activeByStatus.get(status)?.n),
          oldestSeconds: toSecondsOrNull(activeByStatus.get(status)?.oldest),
        })),
        failedRecently: { windowMinutes: RECENT_FAILURE_WINDOW_MINUTES, count: toInt(failedRows[0]?.n) },
        quarantined: {
          total: toInt(quarantinedTotalRows[0]?.n),
          items: quarantinedRows.map(row => ({
            executionId: toInt(row.id),
            ticketId: toInt(row.ticket_id),
            status: row.status as ExecutionStatus,
            reconcileFailures: toInt(row.reconcile_failures),
          })),
        },
      },
      expiry: { warningDays: this.config.expiryWarningDays, expiringSoon: toInt(expiryRows[0]?.soon), expired: toInt(expiryRows[0]?.expired) },
    }
  }

  /** Redis 部分：失败或超时只记日志并返回 null，接口仍返回数据库部分 */
  private async redisPart(): Promise<OpsSummary['workers']> {
    try {
      const { status, snapshots } = await this.workers.overview()
      return {
        online: status.workers,
        lastSeenAt: status.lastSeenAt,
        queueDepth: maxQueueDepth(snapshots),
        lastSuccessfulReconcileAt: latest(snapshots.map(snapshot => snapshot.reconcile?.lastSuccessful?.finishedAt ?? null)),
        snapshots,
      }
    }
    catch (error) {
      this.log.warn('ops.redis_part_failed', { errorClass: errorClassOf(error) })
      return null
    }
  }
}

/** 多个 worker 读到的是同一个队列，取各项的最大值作为当前深度 */
function maxQueueDepth(snapshots: WorkerSnapshot[]): QueueDepth | null {
  const depths = snapshots.map(snapshot => snapshot.queue).filter((queue): queue is QueueDepth => queue !== null && queue !== undefined)
  if (depths.length === 0)
    return null
  return {
    waiting: Math.max(...depths.map(depth => depth.waiting)),
    active: Math.max(...depths.map(depth => depth.active)),
    delayed: Math.max(...depths.map(depth => depth.delayed)),
    failed: Math.max(...depths.map(depth => depth.failed)),
  }
}

function latest(times: (string | null)[]): string | null {
  const valid = times.filter((time): time is string => typeof time === 'string' && !Number.isNaN(Date.parse(time)))
  return valid.length === 0 ? null : valid.reduce((a, b) => (Date.parse(a) >= Date.parse(b) ? a : b))
}
