import { ExecutionStatus, TicketStatus } from './ticket-status'

/** 工单迁移动作。服务层的条件更新 WHERE 子句与这里的 from 集合保持同一来源 */
export enum TicketTransition {
  EDIT = 'EDIT',
  WITHDRAW = 'WITHDRAW',
  APPROVE = 'APPROVE',
  REJECT = 'REJECT',
  PROVISION_SUCCEED = 'PROVISION_SUCCEED',
  PROVISION_FAIL = 'PROVISION_FAIL',
  RETRY = 'RETRY',
  /** 管理员重置轮次（计划 003 KTD5）：状态不变，只调整轮次额度 */
  RESET_ROUNDS = 'RESET_ROUNDS',
}

const TICKET_TRANSITIONS: Record<TicketTransition, { from: TicketStatus[], to: TicketStatus }> = {
  [TicketTransition.EDIT]: { from: [TicketStatus.PENDING_APPROVAL], to: TicketStatus.PENDING_APPROVAL },
  [TicketTransition.WITHDRAW]: { from: [TicketStatus.PENDING_APPROVAL], to: TicketStatus.WITHDRAWN },
  [TicketTransition.APPROVE]: { from: [TicketStatus.PENDING_APPROVAL], to: TicketStatus.PROVISIONING },
  [TicketTransition.REJECT]: { from: [TicketStatus.PENDING_APPROVAL], to: TicketStatus.REJECTED },
  [TicketTransition.PROVISION_SUCCEED]: { from: [TicketStatus.PROVISIONING], to: TicketStatus.PROVISIONED },
  [TicketTransition.PROVISION_FAIL]: { from: [TicketStatus.PROVISIONING], to: TicketStatus.PROVISION_FAILED },
  [TicketTransition.RETRY]: { from: [TicketStatus.PROVISION_FAILED], to: TicketStatus.PROVISIONING },
  [TicketTransition.RESET_ROUNDS]: { from: [TicketStatus.PROVISION_FAILED], to: TicketStatus.PROVISION_FAILED },
}

/** 返回迁移后的状态；非法迁移返回 null */
export function nextTicketStatus(current: TicketStatus, transition: TicketTransition): TicketStatus | null {
  const rule = TICKET_TRANSITIONS[transition]
  return rule.from.includes(current) ? rule.to : null
}

/** 某个动作允许的起始状态（用于条件更新） */
export function transitionSource(transition: TicketTransition): TicketStatus[] {
  return [...TICKET_TRANSITIONS[transition].from]
}

export function transitionTarget(transition: TicketTransition): TicketStatus {
  return TICKET_TRANSITIONS[transition].to
}

const ALWAYS_TERMINAL = new Set<TicketStatus>([TicketStatus.REJECTED, TicketStatus.WITHDRAWN, TicketStatus.PROVISIONED])

/**
 * 终态：驳回、撤回、已开通；开通失败在轮次达到有效上限后也不再自行变化（计划 003 KTD3）。
 * 管理员重置轮次可以让这样的工单重新可重试，前端据此在重置后恢复刷新。
 */
export function isTicketTerminal(status: TicketStatus, currentRound: number, roundLimit: number): boolean {
  if (ALWAYS_TERMINAL.has(status))
    return true
  return status === TicketStatus.PROVISION_FAILED && currentRound >= roundLimit
}

const EXECUTION_TRANSITIONS: Record<ExecutionStatus, ExecutionStatus[]> = {
  [ExecutionStatus.QUEUED]: [ExecutionStatus.RUNNING, ExecutionStatus.FAILED],
  [ExecutionStatus.RUNNING]: [ExecutionStatus.RUNNING, ExecutionStatus.RETRY_WAIT, ExecutionStatus.SUCCEEDED, ExecutionStatus.FAILED],
  [ExecutionStatus.RETRY_WAIT]: [ExecutionStatus.RUNNING, ExecutionStatus.FAILED],
  [ExecutionStatus.SUCCEEDED]: [],
  [ExecutionStatus.FAILED]: [],
}

/** 仍需要执行器处理的轮次状态 */
export const ACTIVE_EXECUTION_STATUSES: ExecutionStatus[] = [ExecutionStatus.QUEUED, ExecutionStatus.RUNNING, ExecutionStatus.RETRY_WAIT]

/** 执行器可以开始一次新尝试的轮次状态（RUNNING 需租约已过期，由服务层条件更新保证） */
export const CLAIMABLE_EXECUTION_STATUSES: ExecutionStatus[] = [ExecutionStatus.QUEUED, ExecutionStatus.RETRY_WAIT, ExecutionStatus.RUNNING]

export function canTransitionExecution(from: ExecutionStatus, to: ExecutionStatus): boolean {
  return EXECUTION_TRANSITIONS[from].includes(to)
}
