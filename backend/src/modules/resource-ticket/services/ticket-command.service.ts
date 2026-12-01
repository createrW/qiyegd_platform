import { Inject, Injectable, Optional } from '@nestjs/common'
import { InjectEntityManager } from '@nestjs/typeorm'
import { EntityManager } from 'typeorm'
import { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity'

import { BusinessException } from '~/common/exceptions/biz.exception'
import { ErrorEnum } from '~/constants/error-code.constant'

import { Decision, evaluateAction, evaluateSubmit, TicketAction } from '../domain/allowed-actions'
import { ticketPayloadHash } from '../domain/request-hash'
import { roundLimitOf } from '../domain/retry-policy'
import { TicketActor } from '../domain/ticket-scope'
import { TicketTransition, transitionSource, transitionTarget } from '../domain/ticket-state-machine'
import {
  ActorType,
  ApprovalDecision,
  ExecutionStatus,
  ExecutionTrigger,
  RESOURCE_TYPE_DEV_VM,
  TicketEventType,
  TicketStatus,
} from '../domain/ticket-status'
import { CreateTicketDto, TicketContentDto } from '../dto/create-ticket.dto'
import { ApproveTicketDto, RejectTicketDto } from '../dto/decision.dto'
import { ResetRoundsDto } from '../dto/reset-rounds.dto'
import { RetryTicketDto } from '../dto/retry.dto'
import { UpdateTicketDto } from '../dto/update-ticket.dto'
import { VersionDto } from '../dto/version.dto'
import { TicketApprovalEntity } from '../entities/ticket-approval.entity'
import { TicketExecutionEntity } from '../entities/ticket-execution.entity'
import { TicketEntity } from '../entities/ticket.entity'
import { errorClassOf, ResLog } from '../observability/res-log'
import { ResMetricsService } from '../observability/res-metrics.service'
import { ProvisionQueueService } from '../queue/provision-queue.service'
import { RES_TICKET_CONFIG, ResTicketConfig } from '../resource-ticket.config'
import { provisionJobId } from '../resource-ticket.constants'
import { isDuplicateEntry } from '../utils/mysql-errors'
import { withDeadlockRetry } from '../utils/transaction-retry'
import { EventActor, TicketEventService, truncateMessage } from './ticket-event.service'
import { TicketQueryService } from './ticket-query.service'
import { TicketView, toTicketView } from './ticket-views'

export interface SubmitResult {
  ticket: TicketView
  /** 同一幂等键、同一内容的重复提交：返回首次创建的工单 */
  replayed: boolean
}

const SYSTEM_ACTOR: EventActor = { type: ActorType.SYSTEM, name: '系统' }

function userActor(actor: TicketActor): EventActor {
  return { type: ActorType.USER, id: actor.uid, name: actor.name }
}

function contentOf(source: TicketContentDto | TicketEntity) {
  return { spec: source.spec, osImage: source.osImage, durationDays: source.durationDays, purpose: source.purpose }
}

function assertAllowed(decision: Decision): void {
  if (!decision.ok)
    throw new BusinessException(ErrorEnum[decision.reason])
}

/**
 * 工单命令（KTD4/KTD5/KTD9）：每个命令先经带范围读取判定可见性（范围外 2001），再判定动作资格
 * （身份 2004/2005 → 状态 2002 → 轮次上限 2006），然后才在事务内对工单行做带 version 的条件更新；
 * 并发导致影响 0 行时重读工单，区分状态冲突/版本冲突/轮次上限并回滚；子记录与审计事件同事务写入；
 * 需要开通时在事务提交后入队，入队失败只记录、交给对账器补投。
 * 写事务遇到死锁或锁等待超时时整笔重试（计划 003 KTD9）；入队在最终提交之后，只发生一次。
 */
@Injectable()
export class TicketCommandService {
  private readonly log = new ResLog(TicketCommandService.name)

  constructor(
    @InjectEntityManager() private readonly em: EntityManager,
    private readonly queries: TicketQueryService,
    private readonly events: TicketEventService,
    private readonly provisionQueue: ProvisionQueueService,
    @Inject(RES_TICKET_CONFIG) private readonly config: ResTicketConfig,
    @Optional() private readonly metrics?: ResMetricsService,
  ) {}

  async submit(actor: TicketActor, dto: CreateTicketDto): Promise<SubmitResult> {
    assertAllowed(evaluateSubmit(actor))
    const hash = ticketPayloadHash(dto)
    // 先查幂等键，确保已有 clientRequestId 的幂等重放不受新建待审批配额拦截
    const existing = await this.em.findOneBy(TicketEntity, { applicantId: actor.uid, clientRequestId: dto.clientRequestId })
    if (existing) {
      if (existing.clientRequestHash !== hash)
        throw new BusinessException(ErrorEnum.TICKET_IDEMPOTENCY_CONFLICT)
      return { ticket: toTicketView(existing, actor, this.config.maxRounds), replayed: true }
    }

    const pendingCount = await this.em.countBy(TicketEntity, {
      applicantId: actor.uid,
      status: TicketStatus.PENDING_APPROVAL,
    })
    if (pendingCount >= this.config.maxPendingPerUser) {
      this.metrics?.recordQuotaRejected()
      this.log.warn('ticket.quota_rejected', { reason: 'max_pending_per_user', pendingCount, limit: this.config.maxPendingPerUser })
      throw new BusinessException('2010:待审批工单数量已达上限，请先处理已有待审批工单')
    }

    try {
      const ticketId = await withDeadlockRetry(() => this.em.transaction(async (manager) => {
        const result = await manager.insert(TicketEntity, {
          applicantId: actor.uid,
          applicantName: actor.name,
          applicantDeptId: actor.deptId,
          applicantDeptName: actor.deptName ?? '',
          resourceType: RESOURCE_TYPE_DEV_VM,
          ...contentOf(dto),
          status: TicketStatus.PENDING_APPROVAL,
          version: 1,
          clientRequestId: dto.clientRequestId,
          clientRequestHash: hash,
          currentRound: 0,
          submittedAt: new Date(),
        })
        const id = Number(result.identifiers[0].id)
        await this.events.append(manager, {
          ticketId: id,
          eventType: TicketEventType.SUBMITTED,
          actor: userActor(actor),
          toStatus: TicketStatus.PENDING_APPROVAL,
          detail: contentOf(dto),
        })
        return id
      }), { op: 'submit' })
      this.log.info('ticket.submitted', { ticketId })
      return { ticket: await this.viewOf(actor, ticketId), replayed: false }
    }
    catch (error) {
      if (!isDuplicateEntry(error))
        throw error
      // 并发的同键提交会等待首个插入提交后才得到唯一键冲突，此时可以读到已提交的工单
      const concurrent = await this.em.findOneBy(TicketEntity, { applicantId: actor.uid, clientRequestId: dto.clientRequestId })
      if (!concurrent)
        throw error
      if (concurrent.clientRequestHash !== hash)
        throw new BusinessException(ErrorEnum.TICKET_IDEMPOTENCY_CONFLICT)
      return { ticket: toTicketView(concurrent, actor, this.config.maxRounds), replayed: true }
    }
  }

  async edit(actor: TicketActor, id: number, dto: UpdateTicketDto): Promise<TicketView> {
    const ticket = await this.queries.findVisible(actor, id)
    assertAllowed(evaluateAction(actor, ticket, TicketAction.EDIT, this.config.maxRounds))
    const before = contentOf(ticket)
    await withDeadlockRetry(() => this.em.transaction(async (manager) => {
      await this.transitionTicket(manager, id, TicketTransition.EDIT, dto.version, contentOf(dto))
      await this.events.append(manager, {
        ticketId: id,
        eventType: TicketEventType.UPDATED,
        actor: userActor(actor),
        fromStatus: TicketStatus.PENDING_APPROVAL,
        toStatus: TicketStatus.PENDING_APPROVAL,
        detail: { before, after: contentOf(dto), version: dto.version + 1 },
      })
    }), { op: 'edit' })
    this.log.info('ticket.updated', { ticketId: id })
    return this.viewOf(actor, id)
  }

  async withdraw(actor: TicketActor, id: number, dto: VersionDto): Promise<TicketView> {
    const ticket = await this.queries.findVisible(actor, id)
    assertAllowed(evaluateAction(actor, ticket, TicketAction.WITHDRAW, this.config.maxRounds))
    await withDeadlockRetry(() => this.em.transaction(async (manager) => {
      await this.transitionTicket(manager, id, TicketTransition.WITHDRAW, dto.version, { decidedAt: new Date() })
      await this.events.append(manager, {
        ticketId: id,
        eventType: TicketEventType.WITHDRAWN,
        actor: userActor(actor),
        fromStatus: TicketStatus.PENDING_APPROVAL,
        toStatus: TicketStatus.WITHDRAWN,
      })
    }), { op: 'withdraw' })
    this.log.info('ticket.withdrawn', { ticketId: id })
    return this.viewOf(actor, id)
  }

  async approve(actor: TicketActor, id: number, dto: ApproveTicketDto): Promise<TicketView> {
    const ticket = await this.queries.findVisible(actor, id)
    assertAllowed(evaluateAction(actor, ticket, TicketAction.APPROVE, this.config.maxRounds))
    const executionId = await withDeadlockRetry(() => this.em.transaction(async (manager) => {
      const now = new Date()
      await this.transitionTicket(manager, id, TicketTransition.APPROVE, dto.version, {
        currentRound: 1,
        decidedAt: now,
        lastErrorCode: null,
        lastErrorMessage: null,
      })
      await manager.insert(TicketApprovalEntity, {
        ticketId: id,
        approverId: actor.uid,
        approverName: actor.name,
        approverDeptId: actor.deptId,
        decision: ApprovalDecision.APPROVED,
        comment: dto.comment || null,
        ticketVersion: dto.version,
      })
      await this.events.append(manager, {
        ticketId: id,
        eventType: TicketEventType.APPROVED,
        actor: userActor(actor),
        fromStatus: TicketStatus.PENDING_APPROVAL,
        toStatus: TicketStatus.PROVISIONING,
        detail: { comment: dto.comment || null, version: dto.version },
      })
      return this.createExecution(manager, id, 1, ExecutionTrigger.APPROVAL, actor, now)
    }), { op: 'approve' })
    this.log.info('ticket.approved', { ticketId: id, executionId, roundNo: 1 })
    await this.enqueueAfterCommit(id, executionId)
    return this.viewOf(actor, id)
  }

  async reject(actor: TicketActor, id: number, dto: RejectTicketDto): Promise<TicketView> {
    const ticket = await this.queries.findVisible(actor, id)
    assertAllowed(evaluateAction(actor, ticket, TicketAction.REJECT, this.config.maxRounds))
    await withDeadlockRetry(() => this.em.transaction(async (manager) => {
      await this.transitionTicket(manager, id, TicketTransition.REJECT, dto.version, { decidedAt: new Date() })
      await manager.insert(TicketApprovalEntity, {
        ticketId: id,
        approverId: actor.uid,
        approverName: actor.name,
        approverDeptId: actor.deptId,
        decision: ApprovalDecision.REJECTED,
        comment: dto.comment,
        ticketVersion: dto.version,
      })
      await this.events.append(manager, {
        ticketId: id,
        eventType: TicketEventType.REJECTED,
        actor: userActor(actor),
        fromStatus: TicketStatus.PENDING_APPROVAL,
        toStatus: TicketStatus.REJECTED,
        detail: { comment: dto.comment, version: dto.version },
      })
    }), { op: 'reject' })
    this.log.info('ticket.rejected', { ticketId: id })
    return this.viewOf(actor, id)
  }

  async retry(actor: TicketActor, id: number, dto: RetryTicketDto): Promise<TicketView> {
    const ticket = await this.queries.findVisible(actor, id)
    assertAllowed(evaluateAction(actor, ticket, TicketAction.RETRY, this.config.maxRounds))
    const newRound = dto.expectedRound + 1
    const executionId = await withDeadlockRetry(() => this.em.transaction(async (manager) => {
      const now = new Date()
      await this.transitionTicket(
        manager,
        id,
        TicketTransition.RETRY,
        null,
        { currentRound: newRound, lastErrorCode: null, lastErrorMessage: null, finishedAt: null },
        dto.expectedRound,
      )
      await this.events.append(manager, {
        ticketId: id,
        eventType: TicketEventType.RETRY_REQUESTED,
        actor: userActor(actor),
        fromStatus: TicketStatus.PROVISION_FAILED,
        toStatus: TicketStatus.PROVISIONING,
        detail: { roundNo: newRound },
      })
      return this.createExecution(manager, id, newRound, ExecutionTrigger.MANUAL_RETRY, actor, now)
    }), { op: 'retry' })
    this.log.info('ticket.retried', { ticketId: id, executionId, roundNo: newRound })
    await this.enqueueAfterCommit(id, executionId)
    return this.viewOf(actor, id)
  }

  /**
   * 管理员重置轮次（计划 003 KTD3/KTD5）：把轮次额度设为当前轮次，有效上限变为 current_round + maxRounds，
   * 即重新获得 maxRounds 轮；current_round 与轮次编号不变，下一轮仍是 current_round + 1，不会撞上已有轮次的唯一键。
   * 先以行锁读出重置前的值供事件使用，再做带状态、版本与"已用尽"条件的更新；影响 0 行时按冲突解释返回 2001/2002/2003。
   * 不入队：重置后由申请人、本部门主管或管理员发起重试。
   */
  async resetRounds(actor: TicketActor, id: number, dto: ResetRoundsDto): Promise<TicketView> {
    const ticket = await this.queries.findVisible(actor, id)
    assertAllowed(evaluateAction(actor, ticket, TicketAction.RESET_ROUNDS, this.config.maxRounds))
    await withDeadlockRetry(() => this.em.transaction(async (manager) => {
      const before = await manager
        .createQueryBuilder(TicketEntity, 't')
        .select(['t.id', 't.currentRound', 't.roundCredit'])
        .setLock('pessimistic_write')
        .where('t.id = :id', { id })
        .getOne()
      const result = await manager
        .createQueryBuilder()
        .update(TicketEntity)
        .set({ roundCredit: () => 'current_round', version: () => 'version + 1' })
        .where('id = :id', { id })
        .andWhere('status IN (:...fromStatuses)', { fromStatuses: transitionSource(TicketTransition.RESET_ROUNDS) })
        .andWhere('version = :version', { version: dto.version })
        .andWhere('current_round >= :maxRounds + round_credit', { maxRounds: this.config.maxRounds })
        .execute()
      if (!before || result.affected !== 1)
        throw await this.explainConflict(manager, id, TicketTransition.RESET_ROUNDS, dto.version)
      await this.events.append(manager, {
        ticketId: id,
        eventType: TicketEventType.ROUNDS_RESET,
        actor: userActor(actor),
        fromStatus: TicketStatus.PROVISION_FAILED,
        toStatus: TicketStatus.PROVISION_FAILED,
        detail: {
          reason: dto.reason,
          version: dto.version,
          before: { currentRound: before.currentRound, roundCredit: before.roundCredit },
          after: { currentRound: before.currentRound, roundCredit: before.currentRound },
        },
      })
    }), { op: 'reset_rounds' })
    this.log.info('ticket.rounds_reset', { ticketId: id })
    return this.viewOf(actor, id)
  }

  /**
   * 带条件的状态迁移：状态必须在迁移表允许的起始集合内；给定 expectedVersion 时版本必须一致；
   * 重试另需当前轮次等于页面看到的轮次且小于有效上限（配置上限 + 本行的 round_credit，计划 003 KTD3）。
   * 影响 0 行即回滚并给出具体原因。
   */
  private async transitionTicket(
    manager: EntityManager,
    id: number,
    transition: TicketTransition,
    expectedVersion: number | null,
    patch: QueryDeepPartialEntity<TicketEntity>,
    expectedRound?: number,
  ): Promise<void> {
    const qb = manager
      .createQueryBuilder()
      .update(TicketEntity)
      .set({ ...patch, status: transitionTarget(transition), version: () => 'version + 1' })
      .where('id = :id', { id })
      .andWhere('status IN (:...fromStatuses)', { fromStatuses: transitionSource(transition) })
    if (expectedVersion !== null)
      qb.andWhere('version = :expectedVersion', { expectedVersion })
    if (expectedRound !== undefined) {
      qb.andWhere('current_round = :expectedRound', { expectedRound })
        .andWhere('current_round < :maxRounds + round_credit', { maxRounds: this.config.maxRounds })
    }
    const result = await qb.execute()
    if (result.affected !== 1)
      throw await this.explainConflict(manager, id, transition, expectedVersion, expectedRound)
  }

  /**
   * 条件更新影响 0 行后的原因判定。UPDATE 已等到行锁释放，随后的普通读取能看到胜出事务的提交结果。
   * 页面看到的版本或轮次已过期统一返回 2003，提示刷新。
   */
  private async explainConflict(
    manager: EntityManager,
    id: number,
    transition: TicketTransition,
    expectedVersion: number | null,
    expectedRound?: number,
  ): Promise<BusinessException> {
    const current = await manager.findOneBy(TicketEntity, { id })
    if (!current)
      return new BusinessException(ErrorEnum.TICKET_NOT_FOUND)
    if (!transitionSource(transition).includes(current.status))
      return new BusinessException(ErrorEnum.TICKET_STATE_CONFLICT)
    if (transition === TicketTransition.RETRY && current.currentRound >= roundLimitOf(this.config.maxRounds, current.roundCredit))
      return new BusinessException(ErrorEnum.TICKET_RETRY_LIMIT_REACHED)
    if (expectedVersion !== null && current.version !== expectedVersion)
      return new BusinessException(ErrorEnum.TICKET_VERSION_CONFLICT)
    if (expectedRound !== undefined && current.currentRound !== expectedRound)
      return new BusinessException(ErrorEnum.TICKET_VERSION_CONFLICT)
    return new BusinessException(ErrorEnum.TICKET_STATE_CONFLICT)
  }

  /** 在调用方事务内创建执行轮次（唯一约束 ticket_id + round_no 兜底），并写入入队事件 */
  private async createExecution(
    manager: EntityManager,
    ticketId: number,
    roundNo: number,
    trigger: ExecutionTrigger,
    actor: TicketActor,
    now: Date,
  ): Promise<number> {
    const result = await manager.insert(TicketExecutionEntity, {
      ticketId,
      roundNo,
      trigger,
      triggeredBy: actor.uid,
      triggeredByName: actor.name,
      status: ExecutionStatus.QUEUED,
      maxAttempts: this.config.provisionAttempts,
      failedAttempts: 0,
      queuedAt: now,
    })
    const executionId = Number(result.identifiers[0].id)
    await manager.update(TicketExecutionEntity, { id: executionId }, { jobId: provisionJobId(executionId) })
    await manager.update(TicketEntity, { id: ticketId }, { currentExecutionId: executionId })
    await this.events.append(manager, {
      ticketId,
      eventType: TicketEventType.EXECUTION_QUEUED,
      actor: userActor(actor),
      executionId,
      detail: { roundNo, maxAttempts: this.config.provisionAttempts, trigger },
    })
    return executionId
  }

  /** 事务提交后入队；失败不回滚业务，只记录并写一条入队失败事件，等待对账器补投（KTD9） */
  private async enqueueAfterCommit(ticketId: number, executionId: number): Promise<void> {
    try {
      await this.provisionQueue.enqueue(executionId)
    }
    catch (error) {
      const message = truncateMessage((error as Error)?.message)
      this.log.error('enqueue.failed', { ticketId, executionId, errorClass: errorClassOf(error), errorMessage: message })
      try {
        await this.events.append(this.em, {
          ticketId,
          eventType: TicketEventType.ENQUEUE_FAILED,
          actor: SYSTEM_ACTOR,
          executionId,
          detail: { message },
        })
      }
      catch (eventError) {
        this.log.error('enqueue.event_failed', { ticketId, executionId, errorClass: errorClassOf(eventError) })
      }
    }
  }

  private async viewOf(actor: TicketActor, id: number): Promise<TicketView> {
    return toTicketView(await this.queries.findVisible(actor, id), actor, this.config.maxRounds)
  }
}
