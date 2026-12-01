import { BeforeApplicationShutdown, Inject, Injectable, OnApplicationBootstrap, Optional } from '@nestjs/common'
import { SchedulerRegistry } from '@nestjs/schedule'
import { InjectEntityManager } from '@nestjs/typeorm'
import { EntityManager } from 'typeorm'

import { INTERRUPTED_ATTEMPT_LIMIT, remainingAutoAttempts } from '../domain/retry-policy'
import { ACTIVE_EXECUTION_STATUSES } from '../domain/ticket-state-machine'
import { ActorType, AttemptStatus, ExecutionStatus, TicketEventType, TicketStatus } from '../domain/ticket-status'
import { TicketAttemptEntity } from '../entities/ticket-attempt.entity'
import { TicketExecutionEntity } from '../entities/ticket-execution.entity'
import { TicketEntity } from '../entities/ticket.entity'
import { errorClassOf, ResLog } from '../observability/res-log'
import { ResMetricsService } from '../observability/res-metrics.service'
import { isLiveJobState, ProvisionQueueService } from '../queue/provision-queue.service'
import { RedisOpError } from '../queue/redis-timeout'
import { RES_TICKET_CONFIG, ResTicketConfig } from '../resource-ticket.config'
import { provisionJobId } from '../resource-ticket.constants'
import { EventActor, TicketEventService } from '../services/ticket-event.service'
import { isConnectionError, isDeadlockOrLockWait, mysqlErrorCode } from '../utils/mysql-errors'
import { lockTicketRow } from '../utils/transaction-retry'
import { INTERRUPTED_ERROR_CODE } from './provision-executor.service'

export enum ReconcileAction {
  HEALTHY = 'HEALTHY',
  REQUEUED = 'REQUEUED',
  FAILED = 'FAILED',
  SKIPPED = 'SKIPPED',
  /** 死锁或锁等待超时：跳过该行、不计数，下一次扫描再处理（计划 003 KTD8） */
  DEFERRED = 'DEFERRED',
  /** 其他错误：该行已回滚，另开短事务把对账失败计数加 1 */
  ERROR = 'ERROR',
  /** 其他错误且计数达到上限：该轮次退出候选集，等待人工处置 */
  QUARANTINED = 'QUARANTINED',
}

export interface ReconcileReport {
  scanned: number
  results: { executionId: number, action: ReconcileAction }[]
  /** 本次扫描因 Redis 操作失败或数据库连接错误而提前结束：当前候选已回滚、不计数，其余候选留待下一周期 */
  aborted?: { executionId: number, reason: string }
}

/** 一次扫描的统计；心跳服务把最近一次与最近一次成功（未提前结束）的统计写进 worker 快照（计划 003 KTD11） */
export interface ReconcileScanStats {
  finishedAt: string
  scanned: number
  healthy: number
  requeued: number
  failed: number
  deferred: number
  errors: number
  quarantined: number
  aborted: boolean
  durationMs: number
}

export const RECONCILE_INTERVAL_NAME = 'res-provision-reconcile'
export const REPEATED_INTERRUPTION_CODE = 'WORKER_INTERRUPTED_REPEATEDLY'
export const ATTEMPTS_EXHAUSTED_CODE = 'ATTEMPTS_EXHAUSTED'
export const ORPHANED_EXECUTION_CODE = 'TICKET_NOT_PROVISIONING'
/** 补投达到上限后任务仍然丢失（计划 003 KTD8） */
export const RECONCILE_REQUEUE_LIMIT_CODE = 'RECONCILE_REQUEUE_LIMIT'

const SYSTEM_ACTOR: EventActor = { type: ActorType.SYSTEM, name: '对账器' }

/** 候选条件中的“租约为空或已过期”，与执行服务的抢占条件一致（数据库时间） */
const LEASE_FREE = '(e.lease_until IS NULL OR e.lease_until < NOW(3))'

interface RowOutcome {
  action: ReconcileAction
  /** 本行事务关闭了轮次：提交之后再记日志，日志与已提交的状态一致 */
  closed?: { ticketId: number, code: string }
}

/**
 * 对账器（KTD9）：数据库是权威，队列只是投递机制。启动时与每 15 秒扫描一次仍在进行中、超过最小年龄、
 * 租约为空或已过期、对账失败计数未达上限的执行轮次（年龄以 updated_at 计算，RETRY_WAIT 以 next_retry_at 计算），
 * 按最久未检查优先取一批，对每一行在行锁内复核：
 * - 本轮中断（含执行者已失联的执行中尝试）达到 3 次：置失败（执行器反复中断），不再补投；
 * - 自动尝试次数已用尽：置失败；
 * - bull job 处于 waiting/active/delayed/paused：视为健康；
 * - job 缺失或已 completed/failed：删除旧 job 并按剩余次数补投，写系统事件；补投次数达到上限时改为置失败。
 *
 * 逐行隔离与错误分类（计划 003 KTD8）：Redis 操作错误与数据库连接类错误结束本次扫描且不计数；死锁与锁等待超时
 * 跳过该行、不计数；其余错误另开短事务把该行的对账失败计数加 1，达到上限的行退出候选集。
 */
@Injectable()
export class ProvisionReconcilerService implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly log = new ResLog(ProvisionReconcilerService.name)
  private running = false
  /** 关闭开始后不再启动新扫描（计划 003 KTD13） */
  private stopping = false
  private currentScan: Promise<void> | null = null
  private lastScan: ReconcileScanStats | null = null
  private lastSuccessfulScan: ReconcileScanStats | null = null

  constructor(
    @InjectEntityManager() private readonly em: EntityManager,
    private readonly events: TicketEventService,
    private readonly queue: ProvisionQueueService,
    private readonly scheduler: SchedulerRegistry,
    @Inject(RES_TICKET_CONFIG) private readonly config: ResTicketConfig,
    @Optional() private readonly metrics?: ResMetricsService,
  ) {}

  onApplicationBootstrap(): void {
    void this.runSafely()
    this.scheduler.addInterval(RECONCILE_INTERVAL_NAME, setInterval(() => void this.runSafely(), this.config.reconcileIntervalMs))
    this.log.info('reconcile.started', { limit: this.config.reconcileBatchSize })
  }

  /** 最近一次扫描与最近一次未提前结束的扫描的统计；还没有扫描过时为 null */
  scanStats(): { last: ReconcileScanStats | null, lastSuccessful: ReconcileScanStats | null } {
    return { last: this.lastScan, lastSuccessful: this.lastSuccessfulScan }
  }

  /** 定时入口：防重入标志保证同一进程内扫描不重叠，关闭开始后不再启动；异常只记录不抛出 */
  private async runSafely(): Promise<void> {
    if (this.running || this.stopping)
      return
    this.running = true
    const scan = this.reconcile().then(
      () => undefined,
      (error) => {
        this.log.error('reconcile.crashed', { errorClass: errorClassOf(error) })
      },
    )
    this.currentScan = scan
    try {
      await scan
    }
    finally {
      this.running = false
      this.currentScan = null
    }
  }

  /**
   * 关闭（计划 003 KTD13）：在数据库与队列连接关闭之前执行。清除定时器、不再启动新扫描，
   * 再等进行中的扫描结束，最多 reconcileShutdownWaitMs；超时只记日志，未完成的行事务由数据库回滚，下次启动后重新对账。
   */
  async beforeApplicationShutdown(): Promise<void> {
    this.stopping = true
    if (this.scheduler.doesExist('interval', RECONCILE_INTERVAL_NAME))
      this.scheduler.deleteInterval(RECONCILE_INTERVAL_NAME)
    const scan = this.currentScan
    if (!scan) {
      this.log.info('reconcile.stopped', { state: 'idle' })
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const finished = await Promise.race([
      scan.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), this.config.reconcileShutdownWaitMs)
      }),
    ]).finally(() => clearTimeout(timer))
    if (finished)
      this.log.info('reconcile.stopped', { state: 'scan_finished' })
    else
      this.log.warn('reconcile.stopped', { state: 'scan_abandoned', timeoutMs: this.config.reconcileShutdownWaitMs })
  }

  async reconcile(): Promise<ReconcileReport> {
    const startedAt = Date.now()
    const ids = await this.findCandidates()
    if (ids.length >= this.config.reconcileBatchSize)
      this.log.warn('reconcile.batch_full', { limit: this.config.reconcileBatchSize })
    const results: ReconcileReport['results'] = []
    let aborted: ReconcileReport['aborted']
    for (const executionId of ids) {
      try {
        results.push({ executionId, action: await this.reconcileOne(executionId) })
      }
      catch (error) {
        // Redis 或数据库连接出了问题，逐条再试只会重复等待或失败：当前行事务已回滚，结束本次扫描且不计数（计划 002 KTD3、计划 003 KTD8）
        if (error instanceof RedisOpError || isConnectionError(error)) {
          aborted = { executionId, reason: String((error as Error)?.message ?? error) }
          this.log.warn('reconcile.scan_aborted', { executionId, errorClass: errorClassOf(error) })
          break
        }
        // 单行事务在持有行锁时入队，不能整笔重试：跳过该行、不计数，下一次扫描再处理（计划 003 KTD9）
        if (isDeadlockOrLockWait(error)) {
          this.log.warn('reconcile.row_deferred', { executionId, errorCode: mysqlErrorCode(error) })
          results.push({ executionId, action: ReconcileAction.DEFERRED })
          continue
        }
        results.push({ executionId, action: await this.recordRowFailure(executionId, error) })
      }
    }
    const report: ReconcileReport = aborted ? { scanned: ids.length, results, aborted } : { scanned: ids.length, results }
    this.rememberScan(report, Date.now() - startedAt)
    return report
  }

  private async findCandidates(): Promise<number[]> {
    const minAgeMicros = Math.trunc(this.config.reconcileMinAgeMs) * 1000
    const rows: { id: number }[] = await this.em
      .createQueryBuilder(TicketExecutionEntity, 'e')
      .select('e.id', 'id')
      .where('e.status IN (:...active)', { active: ACTIVE_EXECUTION_STATUSES })
      .andWhere(LEASE_FREE)
      .andWhere('e.reconcile_failures < :failureLimit', { failureLimit: this.config.reconcileFailureLimit })
      .andWhere(
        `CASE WHEN e.status = :retryWait AND e.next_retry_at IS NOT NULL THEN e.next_retry_at ELSE e.updated_at END`
        + ` < DATE_SUB(NOW(3), INTERVAL ${minAgeMicros} MICROSECOND)`,
        { retryWait: ExecutionStatus.RETRY_WAIT },
      )
      // 最久未检查的优先：MySQL 升序排序时 NULL 排在最前，从未检查过的行先处理，健康的行不会长期占满单批名额
      .orderBy('e.lastReconciledAt', 'ASC')
      .addOrderBy('e.id', 'ASC')
      .limit(this.config.reconcileBatchSize)
      .getRawMany()
    return rows.map(row => Number(row.id))
  }

  private async reconcileOne(executionId: number): Promise<ReconcileAction> {
    const outcome = await this.em.transaction(async (manager): Promise<RowOutcome> => {
      // 行锁内复核：扫描与处理之间执行者可能已经抢到租约或写入结果，或另一个副本已把该行计入暂停
      const execution = await manager
        .createQueryBuilder(TicketExecutionEntity, 'e')
        .setLock('pessimistic_write')
        .where('e.id = :id', { id: executionId })
        .andWhere('e.status IN (:...active)', { active: ACTIVE_EXECUTION_STATUSES })
        .andWhere(LEASE_FREE)
        .andWhere('e.reconcile_failures < :failureLimit', { failureLimit: this.config.reconcileFailureLimit })
        .getOne()
      if (!execution)
        return { action: ReconcileAction.SKIPPED }

      const ticket = await manager.findOneBy(TicketEntity, { id: execution.ticketId })
      if (!ticket || ticket.status !== TicketStatus.PROVISIONING || Number(ticket.currentExecutionId) !== execution.id)
        return this.closeRound(manager, execution, ORPHANED_EXECUTION_CODE, '工单已不在本轮开通中，执行轮次由对账器关闭', false)

      // 租约已过期的执行中尝试说明执行者已失联，与已标记的中断一并计数
      const interrupted = await manager.count(TicketAttemptEntity, {
        where: [
          { executionId: execution.id, status: AttemptStatus.INTERRUPTED },
          { executionId: execution.id, status: AttemptStatus.RUNNING },
        ],
      })
      if (interrupted >= INTERRUPTED_ATTEMPT_LIMIT)
        return this.closeRound(manager, execution, REPEATED_INTERRUPTION_CODE, `执行器反复中断（本轮已中断 ${interrupted} 次），停止自动补投`, true)

      const remaining = remainingAutoAttempts(execution.maxAttempts, execution.failedAttempts)
      if (remaining <= 0) {
        return this.closeRound(
          manager,
          execution,
          execution.lastErrorCode ?? ATTEMPTS_EXHAUSTED_CODE,
          execution.lastErrorMessage ?? `本轮自动尝试次数已用尽（${execution.failedAttempts}/${execution.maxAttempts}）`,
          true,
        )
      }

      // 已补投到上限：任务仍在队列里就继续等，否则不再补投，按失败收尾（计划 003 KTD8）
      if (execution.requeueCount >= this.config.requeueLimit) {
        if (isLiveJobState(await this.queue.jobState(execution.id))) {
          await this.markReconciled(manager, execution.id)
          return { action: ReconcileAction.HEALTHY }
        }
        return this.closeRound(manager, execution, RECONCILE_REQUEUE_LIMIT_CODE, `已补投 ${execution.requeueCount} 次，任务仍然丢失，停止补投`, true)
      }

      const { action, previousState } = await this.queue.ensureRequeued(execution.id, remaining)
      if (action === 'healthy') {
        await this.markReconciled(manager, execution.id)
        return { action: ReconcileAction.HEALTHY }
      }

      // 补投次数、检查时间与 jobId 同事务写入；同时刷新 updated_at，使补投后的轮次重新计算最小年龄
      await manager.update(TicketExecutionEntity, { id: execution.id }, {
        jobId: provisionJobId(execution.id),
        requeueCount: () => 'requeue_count + 1',
        reconcileFailures: 0,
        lastReconciledAt: () => 'NOW(3)',
      })
      await this.events.append(manager, {
        ticketId: execution.ticketId,
        eventType: TicketEventType.EXECUTION_REQUEUED,
        actor: SYSTEM_ACTOR,
        executionId: execution.id,
        detail: {
          roundNo: execution.roundNo,
          previousJobState: previousState,
          remainingAttempts: remaining,
          executionStatus: execution.status,
          requeueCount: execution.requeueCount + 1,
        },
      })
      return { action: ReconcileAction.REQUEUED }
    })
    if (outcome.closed)
      this.log.warn('reconcile.round_failed', { ticketId: outcome.closed.ticketId, executionId, errorCode: outcome.closed.code })
    return outcome.action
  }

  /** 本行处理成功：在同一事务内记录检查时间并清零对账失败计数 */
  private async markReconciled(manager: EntityManager, executionId: number): Promise<void> {
    await manager.update(TicketExecutionEntity, { id: executionId }, { lastReconciledAt: () => 'NOW(3)', reconcileFailures: 0 })
  }

  private async closeRound(manager: EntityManager, execution: TicketExecutionEntity, code: string, message: string, updateTicket: boolean): Promise<RowOutcome> {
    await this.failExecution(manager, execution, code, message, updateTicket)
    return { action: ReconcileAction.FAILED, closed: { ticketId: execution.ticketId, code } }
  }

  /**
   * 其他错误（计划 003 KTD8）：该行事务已回滚，另开短事务把对账失败计数加 1 并记录检查时间。
   * 计数达到上限的轮次退出候选集，记一条 reconcile.quarantined，等待人工按上线前置清单处置；
   * 不按失败收尾，因为收尾在同一行上执行，多半会遇到同样的错误。计数这一步失败只记日志，不影响其余候选。
   */
  private async recordRowFailure(executionId: number, error: unknown): Promise<ReconcileAction> {
    const limit = this.config.reconcileFailureLimit
    let counted: { ticketId: number, failures: number } | null
    try {
      counted = await this.em.transaction(async (manager) => {
        await manager
          .createQueryBuilder()
          .update(TicketExecutionEntity)
          .set({ reconcileFailures: () => 'reconcile_failures + 1', lastReconciledAt: () => 'NOW(3)' })
          .where('id = :id', { id: executionId })
          .execute()
        const row = await manager.findOne(TicketExecutionEntity, { where: { id: executionId }, select: { id: true, ticketId: true, reconcileFailures: true } })
        return row ? { ticketId: row.ticketId, failures: row.reconcileFailures } : null
      })
    }
    catch (countError) {
      this.log.error('reconcile.count_failed', { executionId, errorClass: errorClassOf(countError) })
      return ReconcileAction.ERROR
    }
    this.log.warn('reconcile.row_failed', { ticketId: counted?.ticketId, executionId, failures: counted?.failures, limit, errorClass: errorClassOf(error) })
    if (counted && counted.failures >= limit) {
      this.log.error('reconcile.quarantined', { ticketId: counted.ticketId, executionId, failures: counted.failures, limit })
      return ReconcileAction.QUARANTINED
    }
    return ReconcileAction.ERROR
  }

  private rememberScan(report: ReconcileReport, durationMs: number): void {
    const count = (action: ReconcileAction) => report.results.filter(result => result.action === action).length
    const quarantined = count(ReconcileAction.QUARANTINED)
    const stats: ReconcileScanStats = {
      finishedAt: new Date().toISOString(),
      scanned: report.scanned,
      healthy: count(ReconcileAction.HEALTHY),
      requeued: count(ReconcileAction.REQUEUED),
      failed: count(ReconcileAction.FAILED),
      deferred: count(ReconcileAction.DEFERRED),
      errors: count(ReconcileAction.ERROR) + quarantined,
      quarantined,
      aborted: report.aborted !== undefined,
      durationMs,
    }
    this.lastScan = stats
    if (!stats.aborted)
      this.lastSuccessfulScan = stats
    this.metrics?.recordReconcileScan()
    const fields = {
      scanned: stats.scanned,
      healthy: stats.healthy,
      requeued: stats.requeued,
      failed: stats.failed,
      deferred: stats.deferred,
      errors: stats.errors,
      quarantined: stats.quarantined,
      aborted: stats.aborted,
      durationMs,
    }
    if (stats.aborted || stats.errors > 0)
      this.log.warn('reconcile.scan', fields)
    else
      this.log.info('reconcile.scan', fields)
  }

  /**
   * 置轮次失败（释放租约、关闭遗留的执行中尝试）；updateTicket 为 true 时同步把工单置为开通失败。
   * 调用方已锁定执行轮次；这里先锁工单行再写任何数据，与开通结果事务保持同一加锁顺序（计划 003 KTD9）。
   */
  private async failExecution(manager: EntityManager, execution: TicketExecutionEntity, code: string, message: string, updateTicket: boolean): Promise<void> {
    const now = new Date()
    await lockTicketRow(manager, execution.ticketId)
    await manager.update(TicketExecutionEntity, { id: execution.id }, {
      status: ExecutionStatus.FAILED,
      finishedAt: now,
      lastErrorCode: code,
      lastErrorMessage: message,
      nextRetryAt: null,
      leaseOwner: null,
      leaseUntil: null,
      lastReconciledAt: () => 'NOW(3)',
    })

    const leftovers = await manager.find(TicketAttemptEntity, { where: { executionId: execution.id, status: AttemptStatus.RUNNING } })
    for (const leftover of leftovers) {
      await manager.update(TicketAttemptEntity, { id: leftover.id, status: AttemptStatus.RUNNING }, {
        status: AttemptStatus.INTERRUPTED,
        finishedAt: now,
        errorCode: INTERRUPTED_ERROR_CODE,
        errorMessage: '执行者已失联，本次尝试结果未知',
      })
      await this.events.append(manager, {
        ticketId: execution.ticketId,
        eventType: TicketEventType.ATTEMPT_INTERRUPTED,
        actor: SYSTEM_ACTOR,
        executionId: execution.id,
        attemptId: leftover.id,
        detail: { attemptNo: leftover.attemptNo, workerId: leftover.workerId },
      })
    }

    let ticketUpdated = false
    if (updateTicket) {
      const result = await manager
        .createQueryBuilder()
        .update(TicketEntity)
        .set({ status: TicketStatus.PROVISION_FAILED, lastErrorCode: code, lastErrorMessage: message, finishedAt: now, version: () => 'version + 1' })
        .where('id = :id', { id: execution.ticketId })
        .andWhere('status = :provisioning', { provisioning: TicketStatus.PROVISIONING })
        .andWhere('current_execution_id = :executionId', { executionId: execution.id })
        .execute()
      ticketUpdated = result.affected === 1
    }

    await this.events.append(manager, {
      ticketId: execution.ticketId,
      eventType: TicketEventType.EXECUTION_FAILED,
      actor: SYSTEM_ACTOR,
      executionId: execution.id,
      fromStatus: ticketUpdated ? TicketStatus.PROVISIONING : null,
      toStatus: ticketUpdated ? TicketStatus.PROVISION_FAILED : null,
      detail: { roundNo: execution.roundNo, errorCode: code, errorMessage: message, failedAttempts: execution.failedAttempts, maxAttempts: execution.maxAttempts },
    })
  }
}
