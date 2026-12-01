/**
 * 按路由的越权表（计划 003 U13，KTD16）：工单、运维概览与模拟云控制器的每条路由，以及匿名、员工、主管、审计员、管理员各自的预期。
 * - 集成测试（route-table.int-spec.ts）读取 Nest 控制器元数据，断言路由集合与访问方式和本表完全一致，新增路由不会被漏测；
 * - 验收测试（authz-matrix.acc-spec.ts）对运行中的 api 逐条按角色请求，断言结果与本表一致。
 * 探针由中间件答复、不在控制器元数据里，列在表末尾，只由验收测试匿名与按角色请求核对。
 *
 * 角色对应的演示账号：员工 a_emp1（A 部门，工单的申请人）、主管 a_mgr（A 部门）、审计员 auditor、管理员 admin；
 * 跨部门用 B 部门主管 b_mgr 访问 A 部门的工单。各角色的权限码来自种子迁移 1795737600001：
 * 员工 list/create/update/retry/read，主管另有 approval/approve/track/export，审计员 read/track/export，管理员跳过权限码检查。
 */
export const ROLES = ['anonymous', 'employee', 'manager', 'auditor', 'admin'] as const
export type Role = typeof ROLES[number]

/**
 * ok：成功；unauthenticated：HTTP 401（未登录，或模拟云缺少专用令牌）；no-permission：被权限码拦截（1102）；
 * forbidden：通过权限码、被领域层拒绝（2004）；not-found：不在数据范围内（2001）
 */
export type Outcome = 'ok' | 'unauthenticated' | 'no-permission' | 'forbidden' | 'not-found'

/** permission：@Perm 的权限码；login：@AllowAnon（登录即可）；public：@Public 或中间件；mock-token：@Public 且由模拟云令牌头鉴权 */
export type Access = { kind: 'permission', code: string } | { kind: 'login' } | { kind: 'public' } | { kind: 'mock-token' }

/** 工单类路由需要的夹具：申请人 a_emp1 的待审批单、开通失败单（第 1 轮）或轮次已用尽的开通失败单（第 3 轮） */
export type Fixture = 'none' | 'pending' | 'failed' | 'exhausted'

export interface RouteSpec {
  key: string
  method: 'GET' | 'POST' | 'PUT'
  /** /api 之后的路径，路径参数写作 :id */
  path: string
  source: 'controller' | 'middleware'
  access: Access
  fixture: Fixture
  expect: Record<Role, Outcome>
  /** B 部门主管访问 A 部门工单的结果（只对带 :id 的路由） */
  crossDept?: Outcome
}

const perm = (code: string): Access => ({ kind: 'permission', code })

export const ROUTE_TABLE: RouteSpec[] = [
  {
    key: 'meta',
    method: 'GET',
    path: 'res/tickets/meta',
    source: 'controller',
    access: { kind: 'login' },
    fixture: 'none',
    expect: { anonymous: 'unauthenticated', employee: 'ok', manager: 'ok', auditor: 'ok', admin: 'ok' },
  },
  {
    key: 'mine',
    method: 'GET',
    path: 'res/tickets/mine',
    source: 'controller',
    access: perm('res:ticket:list'),
    fixture: 'none',
    expect: { anonymous: 'unauthenticated', employee: 'ok', manager: 'ok', auditor: 'no-permission', admin: 'ok' },
  },
  {
    key: 'approvals',
    method: 'GET',
    path: 'res/tickets/approvals',
    source: 'controller',
    access: perm('res:ticket:approval'),
    fixture: 'none',
    // 管理员跳过权限码检查，但不是主管，审批队列为空页
    expect: { anonymous: 'unauthenticated', employee: 'no-permission', manager: 'ok', auditor: 'no-permission', admin: 'ok' },
  },
  {
    key: 'track',
    method: 'GET',
    path: 'res/tickets',
    source: 'controller',
    access: perm('res:ticket:track'),
    fixture: 'none',
    expect: { anonymous: 'unauthenticated', employee: 'no-permission', manager: 'ok', auditor: 'ok', admin: 'ok' },
  },
  {
    key: 'export',
    method: 'GET',
    path: 'res/tickets/export',
    source: 'controller',
    access: perm('res:ticket:export'),
    fixture: 'none',
    expect: { anonymous: 'unauthenticated', employee: 'no-permission', manager: 'ok', auditor: 'ok', admin: 'ok' },
  },
  {
    key: 'export-logs',
    method: 'GET',
    path: 'res/tickets/export-logs',
    source: 'controller',
    access: perm('res:ticket:export'),
    fixture: 'none',
    // 导出日志只对数据范围为全部的角色开放
    expect: { anonymous: 'unauthenticated', employee: 'no-permission', manager: 'forbidden', auditor: 'ok', admin: 'ok' },
  },
  {
    key: 'detail',
    method: 'GET',
    path: 'res/tickets/:id',
    source: 'controller',
    access: perm('res:ticket:read'),
    fixture: 'pending',
    expect: { anonymous: 'unauthenticated', employee: 'ok', manager: 'ok', auditor: 'ok', admin: 'ok' },
    crossDept: 'not-found',
  },
  {
    key: 'submit',
    method: 'POST',
    path: 'res/tickets',
    source: 'controller',
    access: perm('res:ticket:create'),
    fixture: 'none',
    // 管理员跳过权限码检查，但提交资格只给员工与主管
    expect: { anonymous: 'unauthenticated', employee: 'ok', manager: 'ok', auditor: 'no-permission', admin: 'forbidden' },
  },
  {
    key: 'edit',
    method: 'PUT',
    path: 'res/tickets/:id',
    source: 'controller',
    access: perm('res:ticket:update'),
    fixture: 'pending',
    expect: { anonymous: 'unauthenticated', employee: 'ok', manager: 'forbidden', auditor: 'no-permission', admin: 'forbidden' },
    crossDept: 'not-found',
  },
  {
    key: 'withdraw',
    method: 'POST',
    path: 'res/tickets/:id/withdraw',
    source: 'controller',
    access: perm('res:ticket:update'),
    fixture: 'pending',
    expect: { anonymous: 'unauthenticated', employee: 'ok', manager: 'forbidden', auditor: 'no-permission', admin: 'forbidden' },
    crossDept: 'not-found',
  },
  {
    key: 'approve',
    method: 'POST',
    path: 'res/tickets/:id/approve',
    source: 'controller',
    access: perm('res:ticket:approve'),
    fixture: 'pending',
    expect: { anonymous: 'unauthenticated', employee: 'no-permission', manager: 'ok', auditor: 'no-permission', admin: 'forbidden' },
    crossDept: 'not-found',
  },
  {
    key: 'reject',
    method: 'POST',
    path: 'res/tickets/:id/reject',
    source: 'controller',
    access: perm('res:ticket:approve'),
    fixture: 'pending',
    expect: { anonymous: 'unauthenticated', employee: 'no-permission', manager: 'ok', auditor: 'no-permission', admin: 'forbidden' },
    crossDept: 'not-found',
  },
  {
    key: 'retry',
    method: 'POST',
    path: 'res/tickets/:id/retry',
    source: 'controller',
    access: perm('res:ticket:retry'),
    fixture: 'failed',
    expect: { anonymous: 'unauthenticated', employee: 'ok', manager: 'ok', auditor: 'no-permission', admin: 'ok' },
    crossDept: 'not-found',
  },
  {
    key: 'reset-rounds',
    method: 'POST',
    path: 'res/tickets/:id/reset-rounds',
    source: 'controller',
    access: perm('res:ticket:retry'),
    fixture: 'exhausted',
    // 复用重试的权限码：审计员没有该权限码被拦截；员工与主管通过权限码、被领域层拒绝（计划 003 KTD5）
    expect: { anonymous: 'unauthenticated', employee: 'forbidden', manager: 'forbidden', auditor: 'no-permission', admin: 'ok' },
    crossDept: 'not-found',
  },
  {
    key: 'ops-summary',
    method: 'GET',
    path: 'res/ops/summary',
    source: 'controller',
    access: perm('res:ticket:track'),
    fixture: 'none',
    // 员工没有 track 被权限码拦截；主管有 track，但数据范围不是全部，被服务层拒绝（计划 003 KTD11）
    expect: { anonymous: 'unauthenticated', employee: 'no-permission', manager: 'forbidden', auditor: 'ok', admin: 'ok' },
  },
  {
    key: 'ops-metrics',
    method: 'GET',
    path: 'res/ops/metrics',
    source: 'controller',
    access: perm('res:ticket:track'),
    fixture: 'none',
    expect: { anonymous: 'unauthenticated', employee: 'no-permission', manager: 'forbidden', auditor: 'ok', admin: 'ok' },
  },
  {
    key: 'mock-cloud-instances',
    method: 'POST',
    path: 'mock-cloud/v1/instances',
    source: 'controller',
    access: { kind: 'mock-token' },
    fixture: 'none',
    // 只认模拟云专用令牌：不带令牌时，匿名与各角色的 JWT 都是 401（带令牌的成功路径由 mock-cloud.int-spec.ts 覆盖）
    expect: { anonymous: 'unauthenticated', employee: 'unauthenticated', manager: 'unauthenticated', auditor: 'unauthenticated', admin: 'unauthenticated' },
  },
  {
    key: 'healthz',
    method: 'GET',
    path: 'healthz',
    source: 'middleware',
    access: { kind: 'public' },
    fixture: 'none',
    expect: { anonymous: 'ok', employee: 'ok', manager: 'ok', auditor: 'ok', admin: 'ok' },
  },
  {
    key: 'readyz',
    method: 'GET',
    path: 'readyz',
    source: 'middleware',
    access: { kind: 'public' },
    fixture: 'none',
    expect: { anonymous: 'ok', employee: 'ok', manager: 'ok', auditor: 'ok', admin: 'ok' },
  },
]
