import { canSeeTicket, DataScope, resolveScope, TicketActor } from './ticket-scope'

function actor(overrides: Partial<TicketActor>): TicketActor {
  return {
    uid: 1,
    name: '测试用户',
    deptId: 101,
    deptName: '研发一部（A）',
    roles: [],
    ...overrides,
  }
}

describe('数据范围解析', () => {
  it('admin 与 res_auditor 为全部范围', () => {
    expect(resolveScope(['admin'])).toBe(DataScope.ALL)
    expect(resolveScope(['res_auditor'])).toBe(DataScope.ALL)
  })

  it('仅 res_manager 为本部门范围', () => {
    expect(resolveScope(['res_manager'])).toBe(DataScope.DEPT)
  })

  it('没有相关角色为本人范围', () => {
    expect(resolveScope([])).toBe(DataScope.SELF)
    expect(resolveScope(['res_employee'])).toBe(DataScope.SELF)
    expect(resolveScope(['user'])).toBe(DataScope.SELF)
  })

  it('同时具有员工与主管角色时取更宽的本部门范围', () => {
    expect(resolveScope(['res_employee', 'res_manager'])).toBe(DataScope.DEPT)
  })

  it('同时具有主管与审计员角色时取全部范围', () => {
    expect(resolveScope(['res_manager', 'res_auditor'])).toBe(DataScope.ALL)
  })
})

describe('工单可见性', () => {
  const deptATicket = { applicantId: 200, applicantDeptId: 101 }
  const deptBTicket = { applicantId: 203, applicantDeptId: 102 }

  it('本人范围只能看到本人提交的工单', () => {
    const me = actor({ uid: 200, roles: ['res_employee'] })
    expect(canSeeTicket(me, deptATicket)).toBe(true)
    expect(canSeeTicket(me, { applicantId: 201, applicantDeptId: 101 })).toBe(false)
  })

  it('本部门范围按工单的部门快照判断，看不到其他部门', () => {
    const managerA = actor({ uid: 202, deptId: 101, roles: ['res_employee', 'res_manager'] })
    expect(canSeeTicket(managerA, deptATicket)).toBe(true)
    expect(canSeeTicket(managerA, deptBTicket)).toBe(false)
  })

  it('本部门范围的主管调岗后仍能看到自己以前提交的工单', () => {
    const movedManager = actor({ uid: 202, deptId: 102, roles: ['res_manager'] })
    expect(canSeeTicket(movedManager, { applicantId: 202, applicantDeptId: 101 })).toBe(true)
    expect(canSeeTicket(movedManager, deptATicket)).toBe(false)
  })

  it('没有部门的主管只能看到自己的工单', () => {
    const noDept = actor({ uid: 300, deptId: null, roles: ['res_manager'] })
    expect(canSeeTicket(noDept, { applicantId: 300, applicantDeptId: 101 })).toBe(true)
    expect(canSeeTicket(noDept, deptATicket)).toBe(false)
  })

  it('全部范围可以看到任意部门的工单', () => {
    const auditor = actor({ uid: 205, deptId: 100, roles: ['res_auditor'] })
    expect(canSeeTicket(auditor, deptATicket)).toBe(true)
    expect(canSeeTicket(auditor, deptBTicket)).toBe(true)
  })
})
