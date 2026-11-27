/**
 * 演示数据：用真实 API 生成一组状态各异的工单（待审批、已撤回、已驳回、已开通、开通失败可重试）。
 * 切换模拟云模式时以管理员调用上游“参数配置”接口，结束时复位为 success。
 * 用法（隔离环境内）：scripts/devenv.sh demo [--reset]（--reset 先清空工单数据，仅限 development / test）
 */
import { ApiClient, closeApiClients, ticketBody, waitForTicket } from '../test/support/api-client'
import { openStackDb, setMockMode } from '../test/support/mock-mode'
import { assertSeedAllowed } from './seed-demo'

/** 清空工单与模拟云数据的表（按外键依赖顺序）；只允许 development / test 环境 */
const RESET_TABLES = ['res_ticket_event', 'res_ticket_attempt', 'res_ticket_approval', 'res_export_log', 'mock_cloud_request', 'mock_cloud_instance']

async function resetTickets(): Promise<void> {
  assertSeedAllowed(process.env.NODE_ENV)
  const db = await openStackDb()
  try {
    for (const table of RESET_TABLES)
      await db.query(`DELETE FROM \`${table}\``)
    await db.query('UPDATE res_ticket SET current_execution_id = NULL')
    await db.query('DELETE FROM res_ticket_execution')
    await db.query('DELETE FROM res_ticket')
    console.log('[demo] 已清空工单、执行记录、导出日志与模拟云数据')
  }
  finally {
    await db.end()
  }
}

interface Created {
  id: number
  applicant: string
  status: string
  note: string
}

async function main(): Promise<void> {
  if (process.argv.includes('--reset'))
    await resetTickets()
  const [aEmp1, aEmp2, aMgr, bEmp1, bMgr, admin] = await Promise.all([
    ApiClient.login('a_emp1'),
    ApiClient.login('a_emp2'),
    ApiClient.login('a_mgr'),
    ApiClient.login('b_emp1'),
    ApiClient.login('b_mgr'),
    ApiClient.login('admin', 'a123456'),
  ])
  const created: Created[] = []
  const submit = async (client: ApiClient, purpose: string, overrides: Record<string, unknown> = {}) => {
    const result = await client.post('/res/tickets', ticketBody(purpose, overrides))
    if (result.code !== 200)
      throw new Error(`提交失败：${result.code} ${result.message}`)
    return result.data.ticket
  }

  try {
    await setMockMode(admin, 'success')

    const pending = await submit(aEmp1, '演示：订单服务联调环境（待主管审批）')
    created.push({ id: pending.id, applicant: 'a_emp1', status: '待审批', note: '用 a_mgr 登录可在审批队列处理' })

    const withdrawn = await submit(aEmp1, '演示：临时压测环境（已撤回）', { spec: 'large', osImage: 'rocky-9', durationDays: 3 })
    await aEmp1.post(`/res/tickets/${withdrawn.id}/withdraw`, { version: withdrawn.version })
    created.push({ id: withdrawn.id, applicant: 'a_emp1', status: '已撤回', note: '可“复制再申请”' })

    const rejected = await submit(aEmp2, '演示：数据分析沙箱（将被驳回）', { spec: 'medium', durationDays: 30 })
    await aMgr.post(`/res/tickets/${rejected.id}/reject`, { version: rejected.version, comment: '演示：本季度预算不足，请下季度再申请' })
    created.push({ id: rejected.id, applicant: 'a_emp2', status: '已驳回', note: '详情中可见驳回意见' })

    const provisioned = await submit(bEmp1, '演示：B 部门测试环境（自动开通）', { osImage: 'ubuntu-24.04', durationDays: 14 })
    await bMgr.post(`/res/tickets/${provisioned.id}/approve`, { version: provisioned.version, comment: '演示：同意' })
    await waitForTicket(bEmp1, provisioned.id, ['PROVISIONED'], 30_000)
    created.push({ id: provisioned.id, applicant: 'b_emp1', status: '已开通', note: '详情中可见实例 ID 与 IP' })

    await setMockMode(admin, 'fail')
    const failed = await submit(aEmp2, '演示：集成测试环境（模拟云故障，开通失败）', { spec: 'medium', osImage: 'ubuntu-24.04' })
    await aMgr.post(`/res/tickets/${failed.id}/approve`, { version: failed.version })
    console.log(`[demo] 工单 ${failed.id} 在 fail 模式下开通，等待 3 次尝试结束（约 12 秒）…`)
    await waitForTicket(aEmp2, failed.id, ['PROVISION_FAILED'], 45_000)
    created.push({ id: failed.id, applicant: 'a_emp2', status: '开通失败', note: '可查看失败原因并点击“重试开通”' })
  }
  finally {
    await setMockMode(admin, 'success')
    await closeApiClients()
  }

  console.log('\n[demo] 已生成演示工单（模拟云模式已复位为 success）：')
  console.table(created)
  console.log('[demo] 演示账号密码均为 Qy123456：a_emp1 / a_emp2 / a_mgr（A 部门），b_emp1 / b_mgr（B 部门），auditor（审计）')
}

main().catch((error) => {
  console.error(`[demo] 失败：${(error as Error).message}`)
  process.exit(1)
})
