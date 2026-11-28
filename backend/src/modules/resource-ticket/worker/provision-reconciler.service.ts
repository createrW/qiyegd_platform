import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common'
import { SchedulerRegistry } from '@nestjs/schedule'
import { InjectEntityManager } from '@nestjs/typeorm'
import { EntityManager } from 'typeorm'

import { INTERRUPTED_ATTEMPT_LIMIT, remainingAutoAttempts } from '../domain/retry-policy'
import { ACTIVE_EXECUTION_STATUSES } from '../domain/ticket-state-machine'
import { ActorType, AttemptStatus, ExecutionStatus, TicketEventType, TicketStatus } from '../domain/ticket-status'
import { TicketAttemptEntity } from '../entities/ticket-attempt.entity'
import { TicketExecutionEntity } from '../entities/ticket-execution.entity'
import { TicketEntity } from '../entities/ticket.entity'
import { ProvisionQueueService } from '../queue/provision-queue.service'
import { RedisOpTimeoutError } from '../queue/redis-timeout'
import { RES_TICKET_CONFIG, ResTicketConfig } from '../resource-ticket.config'
import { provisionJobId } from '../resource-ticket.constants'
import { EventActor, TicketEventService } from '../services/ticket-event.service'
import { lockTicketRow } from '../utils/transaction-retry'
import { INTERRUPTED_ERROR_CODE } from './provision-executor.service'

export enum ReconcileAction {
  HEALTHY = 'HEALTHY',
  REQUEUED = 'REQUEUED',
  FAILED = 'FAILED',
  SKIPPED = 'SKIPPED',
}

export interface ReconcileReport {
  scanned: number
  results: { executionId: number, action: ReconcileAction }[]
  /** 本次扫描因 Redis 操作超过等待上限而提前结束：当前候选已回滚，其余候选留待下一周期 */
  aborted?: { executionId: number, reason: string }
}

export const RECONCILE_INTERVAL_NAME = 'res-provision-reconcile'
export const REPEATED_INTERRUPTION_CODE = 'WORKER_INTERRUPTED_REPEATEDLY'
export const ATTEMPTS_EXHAUSTED_CODE = 'ATTEMPTS_EXHAUSTED'
export const ORPHANED_EXECUTION_CODE = 'TICKET_NOT_PROVISIONING'

const SYSTEM_ACTOR: EventActor = { type: ActorType.SYSTEM, name: '对账器' }

/** 候选条件中的“租约为空或已过期”，与执行服务的抢占条件一致（数据库时间） */
const LEASE_FREE = '(e.lease_until IS NULL OR e.lease_until < NOW(3))'

/**
 * 对账器（KTD9）：数据库是权威，队列只是投递机制。启动时与每 15 秒扫描一次仍在进行中、超过最小年龄、
 * 租约为空或已过期的执行轮次（年龄以 updated_at 计算，RETRY_WAIT 以 next_retry_at 计算），对每一行在行锁内复核：
 * - 本轮中断（含执行者已失联的执行中尝试）达到 3 次：置失败（执行器反复中断），不再补投；
 * - 自动尝试次数已用尽：置失败；
 * - bull job 处于 waiting/active/delayed/paused：视为健康；
 * - job 缺失或已 completed/failed：删除旧 job 并按剩余次数补投，写系统事件。
 */
@Injectable()
export class ProvisionReconcilerService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ProvisionReconcilerService.name)
  private running = false

  constructor(
    @InjectEntityManager() private readonly em: EntityManager,
    private readonly events: TicketEventService,
    private readonly queue: ProvisionQueueService,
    private readonly scheduler: SchedulerRegistry,
    @Inject(RES_TICKET_CONFIG) private readonly config: ResTicketConfig,
  ) {}

  onApplicationBootstrap(): void {
    void this.runSafely()
    this.scheduler.addInterval(RECONCILE_INTERVAL_NAME, setInterval(() => void this.runSafely(), this.config.reconcileIntervalMs))
    this.logger.log(`对账器已启动：每 ${this.config.reconcileIntervalMs}ms 扫描，最小年龄 ${this.config.reconcileMinAgeMs}ms，单批上限 ${this.config.reconcileBatchSize}`)
  }

  /** 定时入口：避免重叠运行，异常只记录不抛出 */
  private async runSafely(): Promise<void> {
    if (this.running)
      return
    this.running = true
    try {
      const report = await this.reconcile()
      const acted = report.results.filter(result => result.action === ReconcileAction.REQUEUED || result.action === ReconcileAction.FAILED)
      if (acted.length > 0)
        this.logger.log(`对账完成：扫描 ${report.scanned} 条，处理 ${acted.map(result => `${result.executionId}:${result.action}`).join(', ')}`)
      if (report.aborted)
        this.logger.warn(`对账提前结束：执行轮次 ${report.aborted.executionId} ${report.aborted.reason}；该轮次已回滚，其余 ${report.scanned - report.results.length - 1} 条候选留待下次扫描`)
    }
    catch (error) {
      this.logger.error(`对账失败：${(error as Error)?.message}`)
    }
    finally {
      this.running = false
    }
  }

  async reconcile(): Promise<ReconcileReport> {
    const ids = await this.findCandidates()
    if (ids.length >= this.config.reconcileBatchSize)
      this.logger.warn(`本次对账达到单批上限 ${this.config.reconcileBatchSize}，其余候选留待下次扫描`)
    const results: ReconcileReport['results'] = []
    for (const executionId of ids) {
      try {
        results.push({ executionId, action: await this.reconcileOne(executionId) })
      }
      catch (error) {
        // Redis 卡住时不再逐条各等一次上限：当前行事务已因异常回滚并释放行锁，结束本次扫描，下一周期重试（计划 002 KTD3）
        if (error instanceof RedisOpTimeoutError)
          return { scanned: ids.length, results, aborted: { executionId, reason: error.message } }
        throw error
      }
    }
    return { scanned: ids.length, results }
  }

  private async findCandidates(): Promise<number[]> {
    const minAgeMicros = Math.trunc(this.config.reconcileMinAgeMs) * 1000
    const rows: { id: number }[] = await this.em
      .createQueryBuilder(TicketExecutionEntity, 'e')
      .select('e.id', 'id')
      .where('e.status IN (:...active)', { active: ACTIVE_EXECUTION_STATUSES })
      .andWhere(LEASE_FREE)
      .andWhere(
        `CASE WHEN e.status = :retryWait AND e.next_retry_at IS NOT NULL THEN e.next_retry_at ELSE e.updated_at END`
        + ` < DATE_SUB(NOW(3), INTERVAL ${minAgeMicros} MICROSECOND)`,
        { retryWait: ExecutionStatus.RETRY_WAIT },
      )
      .orderBy('e.id', 'ASC')
      .limit(this.config.reconcileBatchSize)
      .getRawMany()
    return rows.map(row => Number(row.id))
  }

  private async reconcileOne(executionId: number): Promise<ReconcileAction> {
    return this.em.transaction(async (manager) => {
      // 行锁内复核：扫描与处理之间执行者可能已经抢到租约或写入结果
      const execution = await manager
        .createQueryBuilder(TicketExecutionEntity, 'e')
        .setLock('pessimistic_write')
        .where('e.id = :id', { id: executionId })
        .andWhere('e.status IN (:...active)', { active: ACTIVE_EXECUTION_STATUSES })
        .andWhere(LEASE_FREE)
        .getOne()
      if (!execution)
        return ReconcileAction.SKIPPED

      const ticket = await manager.findOneBy(TicketEntity, { id: execution.ticketId })
      if (!ticket || ticket.status !== TicketStatus.PROVISIONING || Number(ticket.currentExecutionId) !== execution.id) {
        await this.failExecution(manager, execution, ORPHANED_EXECUTION_CODE, '工单已不在本轮开通中，执行轮次由对账器关闭', false)
        return ReconcileAction.FAILED
      }

      // 租约已过期的执行中尝试说明执行者已失联，与已标记的中断一并计数
      const interrupted = await manager.count(TicketAttemptEntity, {
        where: [
          { executionId: execution.id, status: AttemptStatus.INTERRUPTED },
          { executionId: execution.id, status: AttemptStatus.RUNNING },
        ],
      })
      if (interrupted >= INTERRUPTED_ATTEMPT_LIMIT) {
        await this.failExecution(manager, execution, REPEATED_INTERRUPTION_CODE, `执行器反复中断（本轮已中断 ${interrupted} 次），停止自动补投`, true)
        return ReconcileAction.FAILED
      }

      const remaining = remainingAutoAttempts(execution.maxAttempts, execution.failedAttempts)
      if (remaining <= 0) {
        await this.failExecution(
          manager,
          execution,
          execution.lastErrorCode ?? ATTEMPTS_EXHAUSTED_CODE,
          execution.lastErrorMessage ?? `本轮自动尝试次数已用尽（${execution.failedAttempts}/${execution.maxAttempts}）`,
          true,
        )
        return ReconcileAction.FAILED
      }

      const { action, previousState } = await this.queue.ensureRequeued(execution.id, remaining)
      if (action === 'healthy')
        return ReconcileAction.HEALTHY

      // 刷新 updated_at，使补投后的轮次重新计算最小年龄
      await manager.update(TicketExecutionEntity, { id: execution.id }, { jobId: provisionJobId(execution.id) })
      await this.events.append(manager, {
        ticketId: execution.ticketId,
        eventType: TicketEventType.EXECUTION_REQUEUED,
        actor: SYSTEM_ACTOR,
        executionId: execution.id,
        detail: { roundNo: execution.roundNo, previousJobState: previousState, remainingAttempts: remaining, executionStatus: execution.status },
      })
      return ReconcileAction.REQUEUED
    })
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
    this.logger.warn(`对账器关闭执行轮次 ${execution.id}（工单 ${execution.ticketId}）：${code} ${message}`)
  }
}
