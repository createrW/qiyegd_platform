/**
 * 数据范围（KTD2）：本人 / 本部门 / 全部。
 * 角色与部门每次请求都从数据库读取，这里只做无 IO 的判定。
 */
export enum DataScope {
  SELF = 'SELF',
  DEPT = 'DEPT',
  ALL = 'ALL',
}

export const ROLE_ADMIN = 'admin'
export const ROLE_EMPLOYEE = 'res_employee'
export const ROLE_MANAGER = 'res_manager'
export const ROLE_AUDITOR = 'res_auditor'

export interface TicketActor {
  uid: number
  name: string
  deptId: number | null
  deptName: string | null
  /** 数据库中的当前角色 value 列表 */
  roles: string[]
}

/** 参与可见性判定的工单字段（部门为提交时的快照） */
export interface ScopedTicket {
  applicantId: number
  applicantDeptId: number
}

export function resolveScope(roles: string[]): DataScope {
  if (roles.includes(ROLE_ADMIN) || roles.includes(ROLE_AUDITOR))
    return DataScope.ALL
  if (roles.includes(ROLE_MANAGER))
    return DataScope.DEPT
  return DataScope.SELF
}

export function hasRole(actor: Pick<TicketActor, 'roles'>, role: string): boolean {
  return actor.roles.includes(role)
}

/** 本人提交的工单始终可见；本部门范围额外看到部门快照相同的工单；全部范围看到所有工单 */
export function canSeeTicket(actor: TicketActor, ticket: ScopedTicket): boolean {
  if (ticket.applicantId === actor.uid)
    return true
  switch (resolveScope(actor.roles)) {
    case DataScope.ALL:
      return true
    case DataScope.DEPT:
      return actor.deptId !== null && actor.deptId !== undefined && ticket.applicantDeptId === actor.deptId
    default:
      return false
  }
}
