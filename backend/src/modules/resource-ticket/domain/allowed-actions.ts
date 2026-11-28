import { canManualRetry, roundLimitOf } from './retry-policy'
import { hasRole, ROLE_ADMIN, ROLE_EMPLOYEE, ROLE_MANAGER, TicketActor } from './ticket-scope'
import { TicketStatus } from './ticket-status'

/** 前端按钮与服务端校验共用的操作代码（R9） */
export enum TicketAction {
  EDIT = 'EDIT',
  WITHDRAW = 'WITHDRAW',
  APPROVE = 'APPROVE',
  REJECT = 'REJECT',
  RETRY = 'RETRY',
  /** 管理员重置轮次（计划 003 KTD5） */
  RESET_ROUNDS = 'RESET_ROUNDS',
  COPY = 'COPY',
}

const ACTION_ORDER: TicketAction[] = [
  TicketAction.EDIT,
  TicketAction.WITHDRAW,
  TicketAction.APPROVE,
  TicketAction.REJECT,
  TicketAction.RETRY,
  TicketAction.RESET_ROUNDS,
  TicketAction.COPY,
]

/** 拒绝原因，取值为 ErrorEnum 的键名，由服务层转换为业务异常 */
export type DenyReason
  = | 'TICKET_STATE_CONFLICT'
    | 'TICKET_ACTION_FORBIDDEN'
    | 'TICKET_SELF_APPROVAL_FORBIDDEN'
    | 'TICKET_RETRY_LIMIT_REACHED'
    | 'TICKET_APPLICANT_NO_DEPT'

// 上游 tsconfig 关闭 strictNullChecks，布尔判别无法收窄，成功分支显式声明 reason?: never
export type Decision = { ok: true, reason?: never } | { ok: false, reason: DenyReason }

export interface ActionTicket {
  applicantId: number
  applicantDeptId: number
  status: TicketStatus
  currentRound: number
  /** 轮次额度（计划 003 KTD3），缺省为 0 */
  roundCredit?: number
}

const allow: Decision = { ok: true }
const deny = (reason: DenyReason): Decision => ({ ok: false, reason })

/** 开通失败且有效轮次已用尽（计划 003 KTD3）：不能再重试，只剩复制再申请或管理员重置轮次 */
function roundsExhausted(ticket: ActionTicket, maxRounds: number): boolean {
  return ticket.status === TicketStatus.PROVISION_FAILED && !canManualRetry(ticket.currentRound, roundLimitOf(maxRounds, ticket.roundCredit))
}

/**
 * 判断调用者能否对一张“已可见”的工单执行某个动作。
 * 检查顺序：身份资格（2004/2005）→ 状态（2002）→ 次数上限（2006）。
 * 可见性（范围外返回 2001）由查询服务负责，不在这里判断。
 */
export function evaluateAction(actor: TicketActor, ticket: ActionTicket, action: TicketAction, maxRounds: number): Decision {
  const isApplicant = ticket.applicantId === actor.uid
  const sameDeptManager = hasRole(actor, ROLE_MANAGER) && actor.deptId !== null && actor.deptId === ticket.applicantDeptId

  switch (action) {
    case TicketAction.EDIT:
    case TicketAction.WITHDRAW:
      if (!isApplicant)
        return deny('TICKET_ACTION_FORBIDDEN')
      return ticket.status === TicketStatus.PENDING_APPROVAL ? allow : deny('TICKET_STATE_CONFLICT')

    case TicketAction.APPROVE:
    case TicketAction.REJECT:
      if (!sameDeptManager)
        return deny('TICKET_ACTION_FORBIDDEN')
      if (isApplicant)
        return deny('TICKET_SELF_APPROVAL_FORBIDDEN')
      return ticket.status === TicketStatus.PENDING_APPROVAL ? allow : deny('TICKET_STATE_CONFLICT')

    case TicketAction.RETRY:
      if (!isApplicant && !sameDeptManager && !hasRole(actor, ROLE_ADMIN))
        return deny('TICKET_ACTION_FORBIDDEN')
      if (ticket.status !== TicketStatus.PROVISION_FAILED)
        return deny('TICKET_STATE_CONFLICT')
      return canManualRetry(ticket.currentRound, roundLimitOf(maxRounds, ticket.roundCredit)) ? allow : deny('TICKET_RETRY_LIMIT_REACHED')

    // 只放行管理员；工单必须开通失败且有效轮次已用尽，否则是状态冲突（2002）而不是上限（2006）
    case TicketAction.RESET_ROUNDS:
      if (!hasRole(actor, ROLE_ADMIN))
        return deny('TICKET_ACTION_FORBIDDEN')
      return roundsExhausted(ticket, maxRounds) ? allow : deny('TICKET_STATE_CONFLICT')

    // 驳回、撤回之外，轮次用尽的开通失败单也可以复制再申请（计划 003 KTD5）
    case TicketAction.COPY:
      if (!isApplicant)
        return deny('TICKET_ACTION_FORBIDDEN')
      return ticket.status === TicketStatus.REJECTED || ticket.status === TicketStatus.WITHDRAWN || roundsExhausted(ticket, maxRounds)
        ? allow
        : deny('TICKET_STATE_CONFLICT')

    default:
      return deny('TICKET_ACTION_FORBIDDEN')
  }
}

/** 列表行与详情返回给前端的允许操作，按固定顺序排列 */
export function listAllowedActions(actor: TicketActor, ticket: ActionTicket, maxRounds: number): TicketAction[] {
  return ACTION_ORDER.filter(action => evaluateAction(actor, ticket, action, maxRounds).ok)
}

/** 提交资格：只有员工或主管角色、且有部门的用户可以提交 */
export function evaluateSubmit(actor: TicketActor): Decision {
  if (!hasRole(actor, ROLE_EMPLOYEE) && !hasRole(actor, ROLE_MANAGER))
    return deny('TICKET_ACTION_FORBIDDEN')
  if (actor.deptId === null || actor.deptId === undefined)
    return deny('TICKET_APPLICANT_NO_DEPT')
  return allow
}
