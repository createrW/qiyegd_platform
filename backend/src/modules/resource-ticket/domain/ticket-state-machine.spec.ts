import { roundLimitOf } from './retry-policy'
import {
  canTransitionExecution,
  isTicketTerminal,
  nextTicketStatus,
  TicketTransition,
} from './ticket-state-machine'
import { ExecutionStatus, TicketStatus } from './ticket-status'

describe('工单状态机', () => {
  it('待审批 → 同意 得到 开通中', () => {
    expect(nextTicketStatus(TicketStatus.PENDING_APPROVAL, TicketTransition.APPROVE)).toBe(TicketStatus.PROVISIONING)
  })

  it('待审批可以修改（状态不变）、撤回、驳回', () => {
    expect(nextTicketStatus(TicketStatus.PENDING_APPROVAL, TicketTransition.EDIT)).toBe(TicketStatus.PENDING_APPROVAL)
    expect(nextTicketStatus(TicketStatus.PENDING_APPROVAL, TicketTransition.WITHDRAW)).toBe(TicketStatus.WITHDRAWN)
    expect(nextTicketStatus(TicketStatus.PENDING_APPROVAL, TicketTransition.REJECT)).toBe(TicketStatus.REJECTED)
  })

  it('已驳回、已撤回、已开通不允许任何迁移', () => {
    for (const status of [TicketStatus.REJECTED, TicketStatus.WITHDRAWN, TicketStatus.PROVISIONED]) {
      for (const transition of Object.values(TicketTransition))
        expect(nextTicketStatus(status, transition)).toBeNull()
    }
  })

  it('开通中只能走向已开通或开通失败', () => {
    expect(nextTicketStatus(TicketStatus.PROVISIONING, TicketTransition.PROVISION_SUCCEED)).toBe(TicketStatus.PROVISIONED)
    expect(nextTicketStatus(TicketStatus.PROVISIONING, TicketTransition.PROVISION_FAIL)).toBe(TicketStatus.PROVISION_FAILED)
    expect(nextTicketStatus(TicketStatus.PROVISIONING, TicketTransition.APPROVE)).toBeNull()
    expect(nextTicketStatus(TicketStatus.PROVISIONING, TicketTransition.RETRY)).toBeNull()
  })

  it('计划 003 KTD5：重置轮次只允许从开通失败出发，且状态保持开通失败', () => {
    expect(nextTicketStatus(TicketStatus.PROVISION_FAILED, TicketTransition.RESET_ROUNDS)).toBe(TicketStatus.PROVISION_FAILED)
    for (const status of [TicketStatus.PENDING_APPROVAL, TicketStatus.PROVISIONING, TicketStatus.PROVISIONED])
      expect(nextTicketStatus(status, TicketTransition.RESET_ROUNDS)).toBeNull()
  })

  it('开通失败 → 重试 得到 开通中；已驳回 → 同意 为非法', () => {
    expect(nextTicketStatus(TicketStatus.PROVISION_FAILED, TicketTransition.RETRY)).toBe(TicketStatus.PROVISIONING)
    expect(nextTicketStatus(TicketStatus.REJECTED, TicketTransition.APPROVE)).toBeNull()
  })

  it('终态判定：开通失败只有在轮次达到上限时才是终态', () => {
    expect(isTicketTerminal(TicketStatus.PROVISIONED, 1, 3)).toBe(true)
    expect(isTicketTerminal(TicketStatus.REJECTED, 0, 3)).toBe(true)
    expect(isTicketTerminal(TicketStatus.PROVISION_FAILED, 2, 3)).toBe(false)
    expect(isTicketTerminal(TicketStatus.PROVISION_FAILED, 3, 3)).toBe(true)
    expect(isTicketTerminal(TicketStatus.PENDING_APPROVAL, 0, 3)).toBe(false)
  })

  it('计划 003 KTD3：终态按有效上限判断——第 3 轮失败、有 1 轮额度时不是终态，第 4 轮失败才是', () => {
    expect(isTicketTerminal(TicketStatus.PROVISION_FAILED, 3, roundLimitOf(3, 1))).toBe(false)
    expect(isTicketTerminal(TicketStatus.PROVISION_FAILED, 3, roundLimitOf(3, 0))).toBe(true)
    expect(isTicketTerminal(TicketStatus.PROVISION_FAILED, 4, roundLimitOf(3, 1))).toBe(true)
    // 额度只影响开通失败；已开通始终是终态
    expect(isTicketTerminal(TicketStatus.PROVISIONED, 1, roundLimitOf(3, 1))).toBe(true)
  })
})

describe('执行轮次状态机', () => {
  it('排队与等待重试都只能进入执行中或被对账置为失败', () => {
    expect(canTransitionExecution(ExecutionStatus.QUEUED, ExecutionStatus.RUNNING)).toBe(true)
    expect(canTransitionExecution(ExecutionStatus.RETRY_WAIT, ExecutionStatus.RUNNING)).toBe(true)
    expect(canTransitionExecution(ExecutionStatus.QUEUED, ExecutionStatus.FAILED)).toBe(true)
    expect(canTransitionExecution(ExecutionStatus.QUEUED, ExecutionStatus.SUCCEEDED)).toBe(false)
  })

  it('执行中可以被接管（执行中→执行中）、进入等待重试、成功或失败', () => {
    for (const to of [ExecutionStatus.RUNNING, ExecutionStatus.RETRY_WAIT, ExecutionStatus.SUCCEEDED, ExecutionStatus.FAILED])
      expect(canTransitionExecution(ExecutionStatus.RUNNING, to)).toBe(true)
  })

  it('成功与失败是终态', () => {
    for (const to of Object.values(ExecutionStatus)) {
      expect(canTransitionExecution(ExecutionStatus.SUCCEEDED, to)).toBe(false)
      expect(canTransitionExecution(ExecutionStatus.FAILED, to)).toBe(false)
    }
  })
})
