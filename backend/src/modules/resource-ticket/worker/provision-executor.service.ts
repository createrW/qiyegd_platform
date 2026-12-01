import { randomBytes } from 'node:crypto'

import { Inject, Injectable, Optional } from '@nestjs/common'
import { InjectEntityManager } from '@nestjs/typeorm'
import { EntityManager } from 'typeorm'
import { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity'

import { backoffDelayMs, isFinalJobAttempt } from '../domain/retry-policy'
import { ACTIVE_EXECUTION_STATUSES, CLAIMABLE_EXECUTION_STATUSES } from '../domain/ticket-state-machine'
import { ActorType, AttemptStatus, ExecutionStatus, TicketEventType, TicketStatus } from '../domain/ticket-status'
import { TicketAttemptEntity } from '../entities/ticket-attempt.entity'
import { TicketExecutionEntity } from '../entities/ticket-execution.entity'
import { TicketEntity } from '../entities/ticket.entity'
import { ResLog } from '../observability/res-log'
import { ResMetricsService } from '../observability/res-metrics.service'
import { RES_TICKET_CONFIG, ResTicketConfig } from '../resource-ticket.config'
import { provisionIdempotencyKey, WORKER_ID } from '../resource-ticket.constants'
import { EventActor, TicketEventService, truncateMessage } from '../services/ticket-event.service'
import { lockTicketRow, withDeadlockRetry } from '../utils/transaction-retry'
import { CloudProvider, ProviderError, ProviderErrorCode, ProvisionedInstance } from './cloud-provider.client'

export interface ExecuteJobInput {
  executionId: number
  /** 本次运行开始时 bull job 已失败的次数 */
  attemptsMade: number
  /** bull job 的总尝试次数 */
  attempts: number
}

export enum ExecuteOutcome {
  /** 重复消息、租约被他人持有或工单已不在本轮开通中：未调用开通接口 */
  SKIPPED = 'SKIPPED',
  SUCCEEDED = 'SUCCEEDED',
  /** 租约已被接管：本次结果放弃写入 */
  ABANDONED = 'ABANDONED',
}

/** ProvisionAttemptError 的附加信息，供处理器决定是否丢弃 job、输出链路日志 */
export interface ProvisionAttemptContext {
  /** 配置类错误为 false（计划 003 KTD4），缺省为 true */
  retryable?: boolean
  httpStatus?: number
  ticketId?: number
}

/** 本次尝试失败且结果已落库；向 bull 抛出，非最后一次时按指数退避重试 */
export class ProvisionAttemptError extends Error {
  readonly retryable: boolean
  readonly httpStatus?: number
  readonly ticketId?: number

  constructor(readonly code: string, message: string, readonly final: boolean, context: ProvisionAttemptContext = {}) {
    super(message)
    this.name = 'ProvisionAttemptError'
    this.retryable = context.retryable ?? true
    this.httpStatus = context.httpStatus
    this.ticketId = context.ticketId
  }
}

/** 结果写入时发现租约已不属于本次执行 */
class LeaseLostError extends Error {}

interface Claim {
  executionId: number
  ticketId: number
  roundNo: number
  attemptId: number
  attemptNo: number
  failedAttempts: number
  maxAttempts: number
  spec: string
  osImage: string
  leaseToken: string
}

export const INTERRUPTED_ERROR_CODE = 'WORKER_INTERRUPTED'

/** 有界并发闸门：保证单进程执行服务侧同时在途的开通数不超过 config.workerConcurrency */
class ConcurrencyGate {
  private active = 0
  private readonly waiters: (() => void)[] = []

  constructor(private readonly limit: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire()
    try {
      return await task()
    }
    finally {
      this.release()
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active += 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      this.waiters.push(() => {
        this.active += 1
        resolve()
      })
    })
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1)
    const next = this.waiters.shift()
    if (next)
      next()
  }
}

/**
 * 开通执行（KTD8）：
 * 1. 事务内锁住执行轮次；轮次已终态或工单不在本轮开通中时跳过（重复消息）。
 * 2. 以 `lease_until IS NULL OR lease_until < NOW(3)` 为条件抢占租约，写入本次唯一令牌；抢不到即跳过、不调用开通接口。
 *    抢到后把本轮遗留的“执行中”尝试标记为中断，再插入新尝试。
 * 3. 以按工单的幂等键调用开通接口。
 * 4. 结果事务先以 `lease_owner = 本次令牌` 条件更新轮次并释放租约，影响 0 行即说明已被接管，整笔放弃；
 *    接着锁定工单行（计划 003 KTD9 的"执行轮次 → 工单"加锁顺序），其后的尝试、工单与事件写入都在这两把行锁保护下完成。
 *    结果事务遇到死锁或锁等待超时时整笔重试，云厂商调用在事务之外，重试不会重复它。时间比较全部使用数据库时间。
 * 链路日志（计划 003 KTD10）在结果事务提交之后输出，日志与已提交的状态一致。
 */
@Injectable()
export class ProvisionExecutorService {
  private readonly log = new ResLog(ProvisionExecutorService.name)
  private readonly actor: EventActor
  private readonly gate: ConcurrencyGate

  constructor(
    @InjectEntityManager() private readonly em: EntityManager,
    private readonly events: TicketEventService,
    private readonly provider: CloudProvider,
    @Inject(RES_TICKET_CONFIG) private readonly config: ResTicketConfig,
    @Inject(WORKER_ID) private readonly workerId: string,
    @Optional() private readonly metrics?: ResMetricsService,
  ) {
    this.actor = { type: ActorType.WORKER, name: workerId }
    this.gate = new ConcurrencyGate(Math.max(1, Math.trunc(config.workerConcurrency || 1)))
  }

  async execute(input: ExecuteJobInput): Promise<ExecuteOutcome> {
    return this.gate.run(() => this.executeInternal(input))
  }

  private async executeInternal(input: ExecuteJobInput): Promise<ExecuteOutcome> {
    const leaseToken = `${this.workerId}:${randomBytes(6).toString('hex')}`
    const claim = await this.claim(input, leaseToken)
    if (!claim) {
      this.metrics?.recordProvisionAttempt('SKIPPED')
      return ExecuteOutcome.SKIPPED
    }
    this.log.info('attempt.started', {
      ...this.chainFields(claim),
      roundNo: claim.roundNo,
      attemptsMade: input.attemptsMade,
    })

    const startedAt = Date.now()
    let instance: ProvisionedInstance
    try {
      instance = await this.provider.createInstance({
        idempotencyKey: provisionIdempotencyKey(claim.ticketId),
        spec: claim.spec,
        osImage: claim.osImage,
        ticketId: claim.ticketId,
      })
    }
    catch (error) {
      const durationMs = Date.now() - startedAt
      const failure = error instanceof ProviderError
        ? error
        : new ProviderError(ProviderErrorCode.UNAVAILABLE, String((error as Error)?.message ?? error))
      // 配置类错误重试也不会改变结果（计划 003 KTD4）；bull 不再重试，或本轮失败次数已到上限，也都按最后一次处理
      const final = !failure.retryable || isFinalJobAttempt(input.attemptsMade, input.attempts) || claim.failedAttempts + 1 >= claim.maxAttempts
      const recorded = await this.recordFailure(claim, failure, final, input, durationMs)
      if (!recorded) {
        this.metrics?.recordProvisionAttempt('ABANDONED', failure.code, durationMs)
        return ExecuteOutcome.ABANDONED
      }
      this.metrics?.recordProvisionAttempt('FAILED', failure.code, durationMs)
      throw new ProvisionAttemptError(failure.code, failure.message, final, {
        retryable: failure.retryable,
        httpStatus: failure.httpStatus,
        ticketId: claim.ticketId,
      })
    }

    const durationMs = Date.now() - startedAt
    const recorded = await this.recordSuccess(claim, instance, durationMs)
    if (!recorded) {
      this.metrics?.recordProvisionAttempt('ABANDONED', null, durationMs)
      return ExecuteOutcome.ABANDONED
    }
    this.metrics?.recordProvisionAttempt('SUCCEEDED', null, durationMs)
    return ExecuteOutcome.SUCCEEDED
  }

  private async claim(input: ExecuteJobInput, leaseToken: string): Promise<Claim | null> {
    return this.em.transaction(async (manager) => {
      const execution = await manager
        .createQueryBuilder(TicketExecutionEntity, 'e')
        .setLock('pessimistic_write')
        .where('e.id = :id', { id: input.executionId })
        .getOne()
      if (!execution) {
        this.log.warn('attempt.skipped', { executionId: input.executionId, workerId: this.workerId, reason: 'execution_missing' })
        return null
      }
      if (!ACTIVE_EXECUTION_STATUSES.includes(execution.status)) {
        // 重复消息：轮次已到终态
        this.log.info('attempt.skipped', { ticketId: execution.ticketId, executionId: execution.id, workerId: this.workerId, reason: 'execution_inactive', state: execution.status })
        return null
      }
      const ticket = await manager.findOneBy(TicketEntity, { id: execution.ticketId })
      if (!ticket || ticket.status !== TicketStatus.PROVISIONING || Number(ticket.currentExecutionId) !== execution.id) {
        this.log.warn('attempt.skipped', {
          ticketId: execution.ticketId,
          executionId: execution.id,
          workerId: this.workerId,
          reason: 'ticket_not_in_round',
          state: ticket?.status ?? 'missing',
        })
        return null
      }

      const claimed = await manager
        .createQueryBuilder()
        .update(TicketExecutionEntity)
        .set({
          status: ExecutionStatus.RUNNING,
          leaseOwner: leaseToken,
          leaseUntil: () => `DATE_ADD(NOW(3), INTERVAL ${Math.trunc(this.config.leaseMs) * 1000} MICROSECOND)`,
          startedAt: () => 'COALESCE(started_at, NOW(3))',
          nextRetryAt: null,
        })
        .where('id = :id', { id: execution.id })
        .andWhere('status IN (:...claimable)', { claimable: CLAIMABLE_EXECUTION_STATUSES })
        .andWhere('(lease_until IS NULL OR lease_until < NOW(3))')
        .execute()
      if (claimed.affected !== 1) {
        this.log.info('attempt.skipped', { ticketId: execution.ticketId, executionId: execution.id, workerId: this.workerId, reason: 'lease_held' })
        return null
      }

      const leftovers = await manager.find(TicketAttemptEntity, {
        where: { executionId: execution.id, status: AttemptStatus.RUNNING },
        order: { attemptNo: 'ASC' },
      })
      for (const leftover of leftovers) {
        await manager.update(TicketAttemptEntity, { id: leftover.id, status: AttemptStatus.RUNNING }, {
          status: AttemptStatus.INTERRUPTED,
          finishedAt: new Date(),
          durationMs: Math.max(0, Date.now() - new Date(leftover.startedAt).getTime()),
          errorCode: INTERRUPTED_ERROR_CODE,
          errorMessage: '执行者中断或被接管，本次尝试结果未知；后续尝试以同一幂等键继续',
        })
        await this.events.append(manager, {
          ticketId: execution.ticketId,
          eventType: TicketEventType.ATTEMPT_INTERRUPTED,
          actor: this.actor,
          executionId: execution.id,
          attemptId: leftover.id,
          detail: { attemptNo: leftover.attemptNo, workerId: leftover.workerId },
        })
      }

      const { maxNo } = await manager
        .createQueryBuilder(TicketAttemptEntity, 'a')
        .select('MAX(a.attemptNo)', 'maxNo')
        .where('a.executionId = :id', { id: execution.id })
        .getRawOne<{ maxNo: number | null }>()
      const attemptNo = Number(maxNo ?? 0) + 1
      const inserted = await manager.insert(TicketAttemptEntity, {
        executionId: execution.id,
        ticketId: execution.ticketId,
        roundNo: execution.roundNo,
        attemptNo,
        status: AttemptStatus.RUNNING,
        workerId: this.workerId,
        jobAttemptsMade: input.attemptsMade,
        startedAt: new Date(),
      })
      const attemptId = Number(inserted.identifiers[0].id)
      await this.events.append(manager, {
        ticketId: execution.ticketId,
        eventType: TicketEventType.ATTEMPT_STARTED,
        actor: this.actor,
        executionId: execution.id,
        attemptId,
        detail: { roundNo: execution.roundNo, attemptNo, jobAttemptsMade: input.attemptsMade, maxAttempts: execution.maxAttempts },
      })

      return {
        executionId: execution.id,
        ticketId: execution.ticketId,
        roundNo: execution.roundNo,
        attemptId,
        attemptNo,
        failedAttempts: execution.failedAttempts,
        maxAttempts: execution.maxAttempts,
        spec: ticket.spec,
        osImage: ticket.osImage,
        leaseToken,
      }
    })
  }

  private async recordSuccess(claim: Claim, instance: ProvisionedInstance, durationMs: number): Promise<boolean> {
    const now = new Date()
    let ticketUpdated = false
    const recorded = await this.writeResult(claim, async (manager) => {
      await this.releaseExecution(manager, claim, {
        status: ExecutionStatus.SUCCEEDED,
        finishedAt: now,
        nextRetryAt: null,
        lastErrorCode: null,
        lastErrorMessage: null,
      })
      await lockTicketRow(manager, claim.ticketId)
      await this.finishAttempt(manager, claim, {
        status: AttemptStatus.SUCCEEDED,
        finishedAt: now,
        durationMs,
        providerInstanceId: instance.instanceId,
      })
      await this.events.append(manager, {
        ticketId: claim.ticketId,
        eventType: TicketEventType.ATTEMPT_SUCCEEDED,
        actor: this.actor,
        executionId: claim.executionId,
        attemptId: claim.attemptId,
        detail: { attemptNo: claim.attemptNo, instanceId: instance.instanceId, existing: instance.existing, durationMs },
      })
      // 完成与到期时间都取数据库时钟（计划 003 KTD6），到期时间 = 完成时间 + 申请天数，二者差值恰好是申请天数
      ticketUpdated = await this.updateTicket(manager, claim, {
        status: TicketStatus.PROVISIONED,
        instanceId: instance.instanceId,
        instanceIp: instance.privateIp,
        finishedAt: () => 'NOW(3)',
        expiresAt: () => 'DATE_ADD(NOW(3), INTERVAL duration_days DAY)',
        lastErrorCode: null,
        lastErrorMessage: null,
      })
      if (ticketUpdated) {
        await this.events.append(manager, {
          ticketId: claim.ticketId,
          eventType: TicketEventType.PROVISIONED,
          actor: this.actor,
          executionId: claim.executionId,
          fromStatus: TicketStatus.PROVISIONING,
          toStatus: TicketStatus.PROVISIONED,
          detail: { roundNo: claim.roundNo, instanceId: instance.instanceId, privateIp: instance.privateIp },
        })
      }
    })
    if (recorded) {
      this.log.info('attempt.succeeded', { ...this.chainFields(claim), durationMs })
      if (ticketUpdated)
        this.log.info('round.provisioned', { ...this.chainFields(claim), roundNo: claim.roundNo })
    }
    return recorded
  }

  private async recordFailure(claim: Claim, failure: ProviderError, final: boolean, input: ExecuteJobInput, durationMs: number): Promise<boolean> {
    const now = new Date()
    const message = truncateMessage(failure.message)
    const delayMs = final ? null : backoffDelayMs(input.attemptsMade + 1, this.config.backoffMs)
    const recorded = await this.writeResult(claim, async (manager) => {
      await this.releaseExecution(manager, claim, {
        status: final ? ExecutionStatus.FAILED : ExecutionStatus.RETRY_WAIT,
        failedAttempts: () => 'failed_attempts + 1',
        lastErrorCode: failure.code,
        lastErrorMessage: message,
        // 下次重试时间按数据库时间写入，与对账器比较时使用的 NOW(3) 同一时钟，不受应用与数据库时钟偏差影响（计划 002 KTD2）
        nextRetryAt: delayMs === null ? null : () => `DATE_ADD(NOW(3), INTERVAL ${Math.trunc(delayMs) * 1000} MICROSECOND)`,
        finishedAt: final ? now : null,
      })
      await lockTicketRow(manager, claim.ticketId)
      await this.finishAttempt(manager, claim, {
        status: AttemptStatus.FAILED,
        finishedAt: now,
        durationMs,
        errorCode: failure.code,
        errorMessage: message,
      })
      await this.events.append(manager, {
        ticketId: claim.ticketId,
        eventType: TicketEventType.ATTEMPT_FAILED,
        actor: this.actor,
        executionId: claim.executionId,
        attemptId: claim.attemptId,
        detail: { attemptNo: claim.attemptNo, errorCode: failure.code, errorMessage: message, durationMs },
      })

      if (final) {
        const creditLimit = Math.max(1, Math.trunc(this.config.maxConfigErrorCredits))
        let creditCapped = false
        if (!failure.retryable) {
          const lockedTicket = await manager.findOne(TicketEntity, {
            where: { id: claim.ticketId },
            select: { id: true, roundCredit: true },
          })
          creditCapped = (lockedTicket?.roundCredit ?? 0) >= creditLimit
        }
        // 配置类错误不计入申请人的轮次上限，但受 maxConfigErrorCredits 封顶保护防无限刷新；
        // SQL 条件更新同时保证原子性与状态一致性，工单已不在本轮开通中时影响 0 行。
        const updated = await this.updateTicket(manager, claim, {
          status: TicketStatus.PROVISION_FAILED,
          lastErrorCode: failure.code,
          lastErrorMessage: message,
          finishedAt: now,
          ...(failure.retryable
            ? {}
            : {
                roundCredit: () => `CASE WHEN round_credit < ${creditLimit} THEN round_credit + 1 ELSE round_credit END`,
              }),
        })
        await this.events.append(manager, {
          ticketId: claim.ticketId,
          eventType: TicketEventType.EXECUTION_FAILED,
          actor: this.actor,
          executionId: claim.executionId,
          fromStatus: updated ? TicketStatus.PROVISIONING : null,
          toStatus: updated ? TicketStatus.PROVISION_FAILED : null,
          detail: {
            roundNo: claim.roundNo,
            failedAttempts: claim.failedAttempts + 1,
            maxAttempts: claim.maxAttempts,
            errorCode: failure.code,
            errorMessage: message,
            countsTowardLimit: failure.retryable,
            httpStatus: failure.httpStatus ?? null,
            ...(updated && creditCapped ? { creditCapped: true } : {}),
          },
        })
        return
      }

      // 仍在开通中，但把最近一次失败原因同步到工单，便于列表与详情定位
      await this.updateTicket(manager, claim, { lastErrorCode: failure.code, lastErrorMessage: message })
      // 事件里的重试时间回读刚写入的列值，保证与对账器看到的一致；delayMs 直接取退避计算值，不用应用时钟去推导
      const scheduled = await manager.findOneOrFail(TicketExecutionEntity, { where: { id: claim.executionId }, select: { id: true, nextRetryAt: true } })
      await this.events.append(manager, {
        ticketId: claim.ticketId,
        eventType: TicketEventType.RETRY_SCHEDULED,
        actor: this.actor,
        executionId: claim.executionId,
        attemptId: claim.attemptId,
        detail: {
          nextAttemptNo: claim.attemptNo + 1,
          nextRetryAt: scheduled.nextRetryAt?.toISOString() ?? null,
          delayMs,
        },
      })
    })
    if (recorded) {
      this.log.warn('attempt.failed', { ...this.chainFields(claim), errorCode: failure.code, httpStatus: failure.httpStatus, durationMs, final })
      if (final)
        this.log.warn('round.failed', { ...this.chainFields(claim), errorCode: failure.code, httpStatus: failure.httpStatus, roundNo: claim.roundNo })
      else
        this.log.info('retry.scheduled', { ...this.chainFields(claim), delayMs })
    }
    return recorded
  }

  /** 链路日志的公共字段，便于按工单、轮次、尝试过滤 */
  private chainFields(claim: Claim) {
    return { ticketId: claim.ticketId, executionId: claim.executionId, attemptNo: claim.attemptNo, workerId: this.workerId }
  }

  /** 结果事务：遇到死锁或锁等待超时时整笔重试；租约丢失时回滚整笔写入并返回 false */
  private async writeResult(claim: Claim, work: (manager: EntityManager) => Promise<void>): Promise<boolean> {
    try {
      await withDeadlockRetry(() => this.em.transaction(work), { op: 'provision_result' })
      return true
    }
    catch (error) {
      if (error instanceof LeaseLostError) {
        this.log.warn('attempt.abandoned', { ...this.chainFields(claim), reason: 'lease_lost' })
        return false
      }
      throw error
    }
  }

  /** 以本次租约令牌为条件更新轮次并释放租约；影响 0 行即已被接管 */
  private async releaseExecution(manager: EntityManager, claim: Claim, patch: QueryDeepPartialEntity<TicketExecutionEntity>): Promise<void> {
    const result = await manager
      .createQueryBuilder()
      .update(TicketExecutionEntity)
      .set({ ...patch, leaseOwner: null, leaseUntil: null })
      .where('id = :id', { id: claim.executionId })
      .andWhere('lease_owner = :leaseToken', { leaseToken: claim.leaseToken })
      .andWhere('status = :running', { running: ExecutionStatus.RUNNING })
      .execute()
    if (result.affected !== 1)
      throw new LeaseLostError()
  }

  private async finishAttempt(manager: EntityManager, claim: Claim, patch: QueryDeepPartialEntity<TicketAttemptEntity>): Promise<void> {
    const result = await manager.update(TicketAttemptEntity, { id: claim.attemptId, status: AttemptStatus.RUNNING }, patch)
    if (result.affected !== 1)
      throw new LeaseLostError()
  }

  /** 工单只在仍处于本轮开通中时更新（KTD8），每次写入递增 version */
  private async updateTicket(manager: EntityManager, claim: Claim, patch: QueryDeepPartialEntity<TicketEntity>): Promise<boolean> {
    const result = await manager
      .createQueryBuilder()
      .update(TicketEntity)
      .set({ ...patch, version: () => 'version + 1' })
      .where('id = :id', { id: claim.ticketId })
      .andWhere('status = :provisioning', { provisioning: TicketStatus.PROVISIONING })
      .andWhere('current_execution_id = :executionId', { executionId: claim.executionId })
      .execute()
    if (result.affected !== 1)
      this.log.warn('ticket.update_skipped', { ticketId: claim.ticketId, executionId: claim.executionId, workerId: this.workerId, reason: 'ticket_not_in_round' })
    return result.affected === 1
  }
}
