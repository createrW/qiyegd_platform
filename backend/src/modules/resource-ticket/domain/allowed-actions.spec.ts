import { evaluateAction, evaluateSubmit, listAllowedActions, TicketAction } from './allowed-actions'
import { TicketActor } from './ticket-scope'
import { TicketStatus } from './ticket-status'

const MAX_ROUNDS = 3

const employeeA: TicketActor = { uid: 200, name: '张三', deptId: 101, deptName: 'A', roles: ['res_employee'] }
const otherEmployeeA: TicketActor = { uid: 201, name: '李四', deptId: 101, deptName: 'A', roles: ['res_employee'] }
const managerA: TicketActor = { uid: 202, name: '王经理', deptId: 101, deptName: 'A', roles: ['res_employee', 'res_manager'] }
const managerB: TicketActor = { uid: 204, name: '钱经理', deptId: 102, deptName: 'B', roles: ['res_employee', 'res_manager'] }
const auditor: TicketActor = { uid: 205, name: '孙审计', deptId: 100, deptName: '演示', roles: ['res_auditor'] }
const admin: TicketActor = { uid: 1, name: 'admin', deptId: 1, deptName: '华东分部', roles: ['admin'] }

function ticket(status: TicketStatus, overrides: Partial<{ applicantId: number, applicantDeptId: number, currentRound: number, roundCredit: number }> = {}) {
  return {
    applicantId: 200,
    applicantDeptId: 101,
    currentRound: 0,
    status,
    ...overrides,
  }
}

describe('允许操作', () => {
  it('申请人在待审批时得到 编辑 与 撤回', () => {
    expect(listAllowedActions(employeeA, ticket(TicketStatus.PENDING_APPROVAL), MAX_ROUNDS))
      .toEqual([TicketAction.EDIT, TicketAction.WITHDRAW])
  })

  it('同部门主管对他人待审批工单得到 同意 与 驳回', () => {
    expect(listAllowedActions(managerA, ticket(TicketStatus.PENDING_APPROVAL), MAX_ROUNDS))
      .toEqual([TicketAction.APPROVE, TicketAction.REJECT])
  })

  it('主管不能审批本人的工单（原因 2005）', () => {
    const own = ticket(TicketStatus.PENDING_APPROVAL, { applicantId: 202 })
    expect(listAllowedActions(managerA, own, MAX_ROUNDS)).toEqual([TicketAction.EDIT, TicketAction.WITHDRAW])
    expect(evaluateAction(managerA, own, TicketAction.APPROVE, MAX_ROUNDS))
      .toEqual({ ok: false, reason: 'TICKET_SELF_APPROVAL_FORBIDDEN' })
  })

  it('他部门主管不能审批（原因 2004）', () => {
    expect(listAllowedActions(managerB, ticket(TicketStatus.PENDING_APPROVAL), MAX_ROUNDS)).toEqual([])
    expect(evaluateAction(managerB, ticket(TicketStatus.PENDING_APPROVAL), TicketAction.APPROVE, MAX_ROUNDS))
      .toEqual({ ok: false, reason: 'TICKET_ACTION_FORBIDDEN' })
  })

  it('同部门的其他员工不能编辑、撤回或审批', () => {
    const pending = ticket(TicketStatus.PENDING_APPROVAL)
    expect(listAllowedActions(otherEmployeeA, pending, MAX_ROUNDS)).toEqual([])
    expect(evaluateAction(otherEmployeeA, pending, TicketAction.EDIT, MAX_ROUNDS)).toEqual({ ok: false, reason: 'TICKET_ACTION_FORBIDDEN' })
  })

  it('审计员在任何状态下都没有修改类操作', () => {
    for (const status of Object.values(TicketStatus)) {
      expect(listAllowedActions(auditor, ticket(status, { currentRound: 1 }), MAX_ROUNDS)).toEqual([])
      expect(evaluateAction(auditor, ticket(status, { currentRound: 1 }), TicketAction.RETRY, MAX_ROUNDS).ok).toBe(false)
    }
  })

  it('管理员对开通失败的工单可以重试，但永远不能审批、编辑或撤回', () => {
    expect(listAllowedActions(admin, ticket(TicketStatus.PROVISION_FAILED, { currentRound: 1 }), MAX_ROUNDS)).toEqual([TicketAction.RETRY])
    expect(evaluateAction(admin, ticket(TicketStatus.PENDING_APPROVAL), TicketAction.APPROVE, MAX_ROUNDS))
      .toEqual({ ok: false, reason: 'TICKET_ACTION_FORBIDDEN' })
    expect(evaluateAction(admin, ticket(TicketStatus.PENDING_APPROVAL), TicketAction.WITHDRAW, MAX_ROUNDS))
      .toEqual({ ok: false, reason: 'TICKET_ACTION_FORBIDDEN' })
  })

  it('申请人与本部门主管可以重试开通失败的工单；轮次达到上限时重试消失（原因 2006）', () => {
    const failed = ticket(TicketStatus.PROVISION_FAILED, { currentRound: 2 })
    expect(listAllowedActions(employeeA, failed, MAX_ROUNDS)).toEqual([TicketAction.RETRY])
    expect(listAllowedActions(managerA, failed, MAX_ROUNDS)).toEqual([TicketAction.RETRY])

    const exhausted = ticket(TicketStatus.PROVISION_FAILED, { currentRound: 3 })
    expect(listAllowedActions(employeeA, exhausted, MAX_ROUNDS)).toEqual([])
    expect(evaluateAction(employeeA, exhausted, TicketAction.RETRY, MAX_ROUNDS)).toEqual({ ok: false, reason: 'TICKET_RETRY_LIMIT_REACHED' })
  })

  it('计划 003 KTD3：重试资格按有效上限判断——第 3 轮失败后有 1 轮额度仍可重试，额度用完再拒绝（原因 2006）', () => {
    const credited = ticket(TicketStatus.PROVISION_FAILED, { currentRound: 3, roundCredit: 1 })
    expect(listAllowedActions(employeeA, credited, MAX_ROUNDS)).toEqual([TicketAction.RETRY])
    expect(evaluateAction(managerA, credited, TicketAction.RETRY, MAX_ROUNDS)).toEqual({ ok: true })

    const noCredit = ticket(TicketStatus.PROVISION_FAILED, { currentRound: 3, roundCredit: 0 })
    expect(evaluateAction(employeeA, noCredit, TicketAction.RETRY, MAX_ROUNDS)).toEqual({ ok: false, reason: 'TICKET_RETRY_LIMIT_REACHED' })

    const creditUsed = ticket(TicketStatus.PROVISION_FAILED, { currentRound: 4, roundCredit: 1 })
    expect(evaluateAction(employeeA, creditUsed, TicketAction.RETRY, MAX_ROUNDS)).toEqual({ ok: false, reason: 'TICKET_RETRY_LIMIT_REACHED' })
  })

  it('状态不符时返回状态冲突（原因 2002）', () => {
    expect(evaluateAction(employeeA, ticket(TicketStatus.PROVISIONING, { currentRound: 1 }), TicketAction.RETRY, MAX_ROUNDS))
      .toEqual({ ok: false, reason: 'TICKET_STATE_CONFLICT' })
    expect(evaluateAction(managerA, ticket(TicketStatus.REJECTED), TicketAction.APPROVE, MAX_ROUNDS))
      .toEqual({ ok: false, reason: 'TICKET_STATE_CONFLICT' })
  })

  it('申请人对本人已驳回、已撤回工单得到 复制再申请，对已开通工单没有', () => {
    expect(listAllowedActions(employeeA, ticket(TicketStatus.REJECTED), MAX_ROUNDS)).toEqual([TicketAction.COPY])
    expect(listAllowedActions(employeeA, ticket(TicketStatus.WITHDRAWN), MAX_ROUNDS)).toEqual([TicketAction.COPY])
    expect(listAllowedActions(employeeA, ticket(TicketStatus.PROVISIONED, { currentRound: 1 }), MAX_ROUNDS)).toEqual([])
  })
})

describe('提交资格', () => {
  it('员工与主管可以提交', () => {
    expect(evaluateSubmit(employeeA)).toEqual({ ok: true })
    expect(evaluateSubmit(managerA)).toEqual({ ok: true })
  })

  it('审计员与管理员不能提交（原因 2004）', () => {
    expect(evaluateSubmit(auditor)).toEqual({ ok: false, reason: 'TICKET_ACTION_FORBIDDEN' })
    expect(evaluateSubmit(admin)).toEqual({ ok: false, reason: 'TICKET_ACTION_FORBIDDEN' })
  })

  it('没有部门的员工不能提交（原因 2008）', () => {
    expect(evaluateSubmit({ ...employeeA, deptId: null, deptName: null })).toEqual({ ok: false, reason: 'TICKET_APPLICANT_NO_DEPT' })
  })
})
