import { listAllowedActions, TicketAction } from '../domain/allowed-actions'
import { roundLimitOf } from '../domain/retry-policy'
import { TicketActor } from '../domain/ticket-scope'
import { isTicketTerminal } from '../domain/ticket-state-machine'
import { TicketApprovalEntity } from '../entities/ticket-approval.entity'
import { TicketAttemptEntity } from '../entities/ticket-attempt.entity'
import { TicketEventEntity } from '../entities/ticket-event.entity'
import { TicketExecutionEntity } from '../entities/ticket-execution.entity'
import { TicketEntity } from '../entities/ticket.entity'

/** 返回给前端的工单视图：显式挑选字段，并附带服务端计算的允许操作（R9） */
export interface TicketView {
  id: number
  applicantId: number
  applicantName: string
  applicantDeptId: number
  applicantDeptName: string
  resourceType: string
  spec: string
  osImage: string
  durationDays: number
  purpose: string
  status: string
  version: number
  currentRound: number
  /** 配置的轮次上限 */
  maxRounds: number
  /** 有效轮次上限 = maxRounds + 工单的轮次额度（计划 003 KTD3）；重试资格与终态都按它判断 */
  roundLimit: number
  instanceId: string | null
  instanceIp: string | null
  lastErrorCode: string | null
  lastErrorMessage: string | null
  submittedAt: Date
  decidedAt: Date | null
  finishedAt: Date | null
  /** 资源到期时间（计划 003 KTD6）：开通成功时写入；剩余天数与是否即将到期由前端按当前时间计算 */
  expiresAt: Date | null
  updatedAt: Date
  terminal: boolean
  allowedActions: TicketAction[]
}

export interface ApprovalView {
  approverId: number
  approverName: string
  decision: string
  comment: string | null
  ticketVersion: number
  createdAt: Date
}

export interface AttemptView {
  id: number
  attemptNo: number
  status: string
  workerId: string
  startedAt: Date
  finishedAt: Date | null
  durationMs: number | null
  errorCode: string | null
  errorMessage: string | null
  providerInstanceId: string | null
}

export interface ExecutionView {
  id: number
  roundNo: number
  trigger: string
  triggeredByName: string
  status: string
  maxAttempts: number
  failedAttempts: number
  nextRetryAt: Date | null
  lastErrorCode: string | null
  lastErrorMessage: string | null
  queuedAt: Date
  startedAt: Date | null
  finishedAt: Date | null
  attempts: AttemptView[]
}

export interface EventView {
  id: number
  eventType: string
  fromStatus: string | null
  toStatus: string | null
  actorType: string
  actorName: string | null
  executionId: number | null
  attemptId: number | null
  detail: Record<string, unknown> | null
  createdAt: Date
}

export interface TicketDetailView {
  ticket: TicketView
  approval: ApprovalView | null
  executions: ExecutionView[]
  events: EventView[]
}

export function toTicketView(ticket: TicketEntity, actor: TicketActor, maxRounds: number): TicketView {
  const roundLimit = roundLimitOf(maxRounds, ticket.roundCredit)
  return {
    id: ticket.id,
    applicantId: ticket.applicantId,
    applicantName: ticket.applicantName,
    applicantDeptId: ticket.applicantDeptId,
    applicantDeptName: ticket.applicantDeptName,
    resourceType: ticket.resourceType,
    spec: ticket.spec,
    osImage: ticket.osImage,
    durationDays: ticket.durationDays,
    purpose: ticket.purpose,
    status: ticket.status,
    version: ticket.version,
    currentRound: ticket.currentRound,
    maxRounds,
    roundLimit,
    instanceId: ticket.instanceId,
    instanceIp: ticket.instanceIp,
    lastErrorCode: ticket.lastErrorCode,
    lastErrorMessage: ticket.lastErrorMessage,
    submittedAt: ticket.submittedAt,
    decidedAt: ticket.decidedAt,
    finishedAt: ticket.finishedAt,
    expiresAt: ticket.expiresAt,
    updatedAt: ticket.updatedAt,
    terminal: isTicketTerminal(ticket.status, ticket.currentRound, roundLimit),
    allowedActions: listAllowedActions(actor, ticket, maxRounds),
  }
}

export function toApprovalView(approval: TicketApprovalEntity | null): ApprovalView | null {
  if (!approval)
    return null
  return {
    approverId: approval.approverId,
    approverName: approval.approverName,
    decision: approval.decision,
    comment: approval.comment,
    ticketVersion: approval.ticketVersion,
    createdAt: approval.createdAt,
  }
}

export function toExecutionViews(executions: TicketExecutionEntity[], attempts: TicketAttemptEntity[]): ExecutionView[] {
  return executions.map(execution => ({
    id: execution.id,
    roundNo: execution.roundNo,
    trigger: execution.trigger,
    triggeredByName: execution.triggeredByName,
    status: execution.status,
    maxAttempts: execution.maxAttempts,
    failedAttempts: execution.failedAttempts,
    nextRetryAt: execution.nextRetryAt,
    lastErrorCode: execution.lastErrorCode,
    lastErrorMessage: execution.lastErrorMessage,
    queuedAt: execution.queuedAt,
    startedAt: execution.startedAt,
    finishedAt: execution.finishedAt,
    attempts: attempts
      .filter(attempt => attempt.executionId === execution.id)
      .sort((a, b) => a.attemptNo - b.attemptNo)
      .map(attempt => ({
        id: attempt.id,
        attemptNo: attempt.attemptNo,
        status: attempt.status,
        workerId: attempt.workerId,
        startedAt: attempt.startedAt,
        finishedAt: attempt.finishedAt,
        durationMs: attempt.durationMs,
        errorCode: attempt.errorCode,
        errorMessage: attempt.errorMessage,
        providerInstanceId: attempt.providerInstanceId,
      })),
  }))
}

export function toEventViews(events: TicketEventEntity[]): EventView[] {
  return events.map(event => ({
    id: event.id,
    eventType: event.eventType,
    fromStatus: event.fromStatus,
    toStatus: event.toStatus,
    actorType: event.actorType,
    actorName: event.actorName,
    executionId: event.executionId,
    attemptId: event.attemptId,
    detail: event.detail,
    createdAt: event.createdAt,
  }))
}
