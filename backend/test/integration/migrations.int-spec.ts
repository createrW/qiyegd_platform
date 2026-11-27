/**
 * U2：迁移、结构性种子与演示数据脚本。运行在隔离环境的 qiyegd_test 库上。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import path from 'node:path'

import mysql from 'mysql2/promise'

import { cleanDemo, DEMO_PASSWORD, DEMO_USERS, seedDemo } from '../../scripts/seed-demo'
import { BACKEND_ROOT, openTestConnection, resetTicketTables, runTypeorm, TEST_DB, testDbEnv } from '../support/test-db'

const NEW_TABLES = [
  'res_ticket',
  'res_ticket_approval',
  'res_ticket_execution',
  'res_ticket_attempt',
  'res_ticket_event',
  'res_export_log',
  'mock_cloud_instance',
  'mock_cloud_request',
]
const DEMO_USER_IDS = DEMO_USERS.map(user => user.id)

function runSeedCli(env: Record<string, string | undefined>, args: string[] = []) {
  try {
    const stdout = execFileSync(path.join(BACKEND_ROOT, 'node_modules/.bin/tsx'), ['scripts/seed-demo.ts', ...args], {
      cwd: BACKEND_ROOT,
      // 只传入必要变量，模拟干净环境（不继承 dev 容器的其他设置）
      env: { PATH: process.env.PATH, ...testDbEnv(), ...env } as unknown as NodeJS.ProcessEnv,
      encoding: 'utf8',
      stdio: 'pipe',
    })
    return { code: 0, output: stdout }
  }
  catch (error) {
    const err = error as { status: number, stdout: string, stderr: string }
    return { code: err.status, output: `${err.stdout}${err.stderr}` }
  }
}

async function count(conn: mysql.Connection, sql: string, params: unknown[] = []): Promise<number> {
  const [rows] = await conn.query<mysql.RowDataPacket[]>(sql, params)
  return Number(rows[0].c)
}

describe('资源工单迁移与演示数据（U2）', () => {
  let conn: mysql.Connection

  beforeAll(async () => {
    conn = await openTestConnection()
  })

  afterAll(async () => {
    // 保持测试库处于“已迁移 + 已写入演示数据”的状态，供其他集成测试使用
    await seedDemo(conn)
    await conn.end()
  })

  it('全部迁移执行后存在 8 张新表与关键唯一约束', async () => {
    const [tables] = await conn.query<mysql.RowDataPacket[]>(
      'SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN (?)',
      [TEST_DB, NEW_TABLES],
    )
    expect(tables.map(row => row.t).sort()).toEqual([...NEW_TABLES].sort())

    const [uniques] = await conn.query<mysql.RowDataPacket[]>(
      'SELECT DISTINCT INDEX_NAME AS i FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND NON_UNIQUE = 0 AND INDEX_NAME <> \'PRIMARY\' AND TABLE_NAME IN (?)',
      [TEST_DB, NEW_TABLES],
    )
    expect(uniques.map(row => row.i)).toEqual(expect.arrayContaining([
      'uk_res_ticket_applicant_request',
      'uk_res_ticket_approval_ticket',
      'uk_res_ticket_execution_round',
      'uk_res_ticket_attempt_no',
      'uk_mock_cloud_instance_key',
    ]))
  })

  it('再次执行 migration:run 没有待执行的迁移', () => {
    expect(runTypeorm(['migration:run'])).toContain('No migrations are pending')
  })

  it('只执行迁移时没有演示账号；seed:demo 后存在且重复执行不产生重复行', async () => {
    await cleanDemo(conn)
    expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_user WHERE id IN (?)', [DEMO_USER_IDS])).toBe(0)
    expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_dept WHERE id IN (100, 101, 102)')).toBe(0)

    await seedDemo(conn)
    await seedDemo(conn)

    expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_user WHERE id IN (?)', [DEMO_USER_IDS])).toBe(6)
    expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_dept WHERE id IN (100, 101, 102)')).toBe(3)
    // 员工 1×3、主管 2×2、审计员 1×1
    expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_user_roles WHERE user_id IN (?)', [DEMO_USER_IDS])).toBe(8)
  })

  it('NODE_ENV 为 production 或未设置时 seed:demo 拒绝执行且不写库', async () => {
    await cleanDemo(conn)

    const asProduction = runSeedCli({ NODE_ENV: 'production' })
    expect(asProduction.code).toBe(1)
    expect(asProduction.output).toContain('拒绝执行')

    const unset = runSeedCli({ NODE_ENV: undefined })
    expect(unset.code).toBe(1)
    expect(unset.output).toContain('(未设置)')

    expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_user WHERE id IN (?)', [DEMO_USER_IDS])).toBe(0)

    const asTest = runSeedCli({ NODE_ENV: 'test' })
    expect(asTest.code).toBe(0)
    expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_user WHERE id IN (?)', [DEMO_USER_IDS])).toBe(6)
  })

  it('seed:demo --clean 删除全部演示用户、角色绑定与部门', async () => {
    await seedDemo(conn)
    const cleaned = runSeedCli({ NODE_ENV: 'test' }, ['--clean'])
    expect(cleaned.code).toBe(0)
    expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_user WHERE id IN (?)', [DEMO_USER_IDS])).toBe(0)
    expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_user_roles WHERE user_id IN (?)', [DEMO_USER_IDS])).toBe(0)
    expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_dept WHERE id IN (100, 101, 102)')).toBe(0)
  })

  it('在已写入演示数据的库上回滚结构性种子不触发外键错误，上游数据不受影响，且可再次恢复', async () => {
    await seedDemo(conn)
    const upstreamUsers = await count(conn, 'SELECT COUNT(*) AS c FROM sys_user WHERE id < 100')
    const upstreamMenus = await count(conn, 'SELECT COUNT(*) AS c FROM sys_menu WHERE id < 200')

    expect(runTypeorm(['migration:revert'])).toContain('ResTicketSeed1795737600001')

    expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_role WHERE id IN (100, 101, 102)')).toBe(0)
    expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_menu WHERE id BETWEEN 200 AND 210')).toBe(0)
    expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_config WHERE `key` = \'res_mock_cloud_mode\'')).toBe(0)
    expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_user_roles WHERE role_id IN (100, 101, 102)')).toBe(0)
    expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_user WHERE id < 100')).toBe(upstreamUsers)
    expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_menu WHERE id < 200')).toBe(upstreamMenus)

    expect(runTypeorm(['migration:run'])).toContain('ResTicketSeed1795737600001')
    await seedDemo(conn)
    expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_role WHERE id IN (100, 101, 102)')).toBe(3)
    expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_role_menus WHERE role_id IN (100, 101, 102)')).toBe(18)
  })

  it('演示账号的口令哈希与上游算法 md5(明文 + psalt) 一致', async () => {
    await seedDemo(conn)
    const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT password, psalt FROM sys_user WHERE username = ?', ['a_emp1'])
    const expected = createHash('md5').update(`${DEMO_PASSWORD}${rows[0].psalt}`).digest('hex')
    expect(rows[0].password).toBe(expected)
  })

  it('唯一约束拒绝重复的 (ticket_id, round_no)', async () => {
    await resetTicketTables(conn)
    const [ticket] = await conn.query<mysql.ResultSetHeader>(
      'INSERT INTO res_ticket (applicant_id, applicant_name, applicant_dept_id, applicant_dept_name, resource_type, spec, os_image, duration_days, purpose, status, client_request_id, client_request_hash, submitted_at) '
      + 'VALUES (200, \'张三\', 101, \'研发一部（A）\', \'DEV_VM\', \'small\', \'debian-12\', 7, \'集成测试\', \'PROVISIONING\', \'it-unique\', \'hash\', NOW(3))',
    )
    const insertExecution = () => conn.query(
      'INSERT INTO res_ticket_execution (ticket_id, round_no, `trigger`, triggered_by, triggered_by_name, status, max_attempts, queued_at) VALUES (?, 1, \'APPROVAL\', 202, \'王经理\', \'QUEUED\', 3, NOW(3))',
      [ticket.insertId],
    )
    await insertExecution()
    await expect(insertExecution()).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' })
    await resetTicketTables(conn)
  })
})
