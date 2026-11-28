/**
 * 计划 001 U2：迁移、结构性种子与演示数据脚本；计划 003 U2：新列的默认值、到期时间回填与项目迁移的回退往返。
 * 运行在隔离环境的 qiyegd_test 库上。
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import path from 'node:path'

import mysql from 'mysql2/promise'
import { QueryRunner } from 'typeorm'

import { ResTicketExpiresBackfill1795824000001 } from '~/migrations/1795824000001-res-ticket-expires-backfill'
import { TicketStatus } from '~/modules/resource-ticket/domain/ticket-status'

import { cleanDemo, DEMO_PASSWORD, DEMO_USERS, seedDemo } from '../../scripts/seed-demo'
import { BACKEND_ROOT, openTestConnection, resetTicketTables, runTypeorm, TEST_DB, testDbEnv } from '../support/test-db'
import { insertTicket, USERS } from '../support/ticket-fixtures'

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

/** 项目自有的四个迁移，按回退顺序（最新在前）排列 */
const PROJECT_MIGRATIONS_NEWEST_FIRST = [
  'ResTicketExpiresBackfill1795824000001',
  'ResTicketProductionReadiness1795824000000',
  'ResTicketSeed1795737600001',
  'ResTicketSchema1795737600000',
]

function isProjectTableLine(line: string): boolean {
  return /^\S+ (?:res_|mock_cloud_)/.test(line)
}

/** 测试库的结构快照：列、索引与外键各一行，按表名与位置排序，便于整体比较 */
async function structureSnapshot(conn: mysql.Connection): Promise<string[]> {
  const [columns] = await conn.query<mysql.RowDataPacket[]>(
    'SELECT TABLE_NAME AS t, COLUMN_NAME AS c, ORDINAL_POSITION AS p, COLUMN_TYPE AS type, IS_NULLABLE AS n, COLUMN_DEFAULT AS d, EXTRA AS x, COLUMN_COMMENT AS m '
    + 'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION',
    [TEST_DB],
  )
  const [indexes] = await conn.query<mysql.RowDataPacket[]>(
    'SELECT TABLE_NAME AS t, INDEX_NAME AS i, SEQ_IN_INDEX AS s, COLUMN_NAME AS c, NON_UNIQUE AS u '
    + 'FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX',
    [TEST_DB],
  )
  const [foreignKeys] = await conn.query<mysql.RowDataPacket[]>(
    'SELECT TABLE_NAME AS t, CONSTRAINT_NAME AS k, REFERENCED_TABLE_NAME AS r, UPDATE_RULE AS up, DELETE_RULE AS del '
    + 'FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = ? ORDER BY TABLE_NAME, CONSTRAINT_NAME',
    [TEST_DB],
  )
  return [
    ...columns.map(r => `column ${r.t}.${r.c} #${r.p} ${r.type} null=${r.n} default=${r.d} ${r.x} ${r.m}`),
    ...indexes.map(r => `index ${r.t}.${r.i} #${r.s} ${r.c} non_unique=${r.u}`),
    ...foreignKeys.map(r => `fk ${r.t}.${r.k} -> ${r.r} ${r.up}/${r.del}`),
  ]
}

/** 各工单的到期时间，统一格式化为毫秒精度的字符串，避免时区换算 */
async function expiresAtById(conn: mysql.Connection): Promise<Map<number, string | null>> {
  const [rows] = await conn.query<mysql.RowDataPacket[]>(
    'SELECT id, DATE_FORMAT(expires_at, \'%Y-%m-%d %H:%i:%s.%f\') AS e FROM res_ticket ORDER BY id',
  )
  return new Map(rows.map(row => [Number(row.id), row.e === null ? null : String(row.e).slice(0, 23)]))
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

    let rerunOutput = ''
    try {
      // 计划 003 的两个迁移排在结构性种子之后，要先回退它们
      expect(runTypeorm(['migration:revert'])).toContain('ResTicketExpiresBackfill1795824000001')
      expect(runTypeorm(['migration:revert'])).toContain('ResTicketProductionReadiness1795824000000')
      expect(runTypeorm(['migration:revert'])).toContain('ResTicketSeed1795737600001')

      expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_role WHERE id IN (100, 101, 102)')).toBe(0)
      expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_menu WHERE id BETWEEN 200 AND 210')).toBe(0)
      expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_config WHERE `key` = \'res_mock_cloud_mode\'')).toBe(0)
      expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_user_roles WHERE role_id IN (100, 101, 102)')).toBe(0)
      expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_user WHERE id < 100')).toBe(upstreamUsers)
      expect(await count(conn, 'SELECT COUNT(*) AS c FROM sys_menu WHERE id < 200')).toBe(upstreamMenus)
    }
    finally {
      // 断言失败时也恢复到最新迁移，避免后续用例在半回退的库上连锁失败
      rerunOutput = runTypeorm(['migration:run'])
    }

    expect(rerunOutput).toContain('ResTicketSeed1795737600001')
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

  it('新列的默认值：工单的轮次额度为 0、到期时间为空；执行轮次的补投与对账计数为 0、检查时间为空（计划 003 U2）', async () => {
    await resetTicketTables(conn)
    // 不写新列，验证的是数据库默认值而不是夹具传入的值
    const [ticket] = await conn.query<mysql.ResultSetHeader>(
      'INSERT INTO res_ticket (applicant_id, applicant_name, applicant_dept_id, applicant_dept_name, resource_type, spec, os_image, duration_days, purpose, status, client_request_id, client_request_hash, submitted_at) '
      + 'VALUES (200, \'张三\', 101, \'研发一部（A）\', \'DEV_VM\', \'small\', \'debian-12\', 7, \'集成测试\', \'PROVISIONING\', \'it-defaults\', \'hash\', NOW(3))',
    )
    await conn.query(
      'INSERT INTO res_ticket_execution (ticket_id, round_no, `trigger`, triggered_by, triggered_by_name, status, max_attempts, queued_at) VALUES (?, 1, \'APPROVAL\', 202, \'王经理\', \'QUEUED\', 3, NOW(3))',
      [ticket.insertId],
    )
    const [rows] = await conn.query<mysql.RowDataPacket[]>(
      'SELECT t.round_credit AS credit, t.expires_at AS expires, e.requeue_count AS requeues, e.reconcile_failures AS failures, e.last_reconciled_at AS lastReconciled '
      + 'FROM res_ticket t JOIN res_ticket_execution e ON e.ticket_id = t.id WHERE t.id = ?',
      [ticket.insertId],
    )
    expect(rows[0]).toEqual({ credit: 0, expires: null, requeues: 0, failures: 0, lastReconciled: null })
    await resetTicketTables(conn)
  })

  it('回填只给开通成功的工单写到期时间，重复执行不改变已有值，down 后置空（计划 003 U2）', async () => {
    await resetTicketTables(conn)
    const withFinishedAt = await insertTicket(conn, { applicant: USERS.aEmp1, status: TicketStatus.PROVISIONED, currentRound: 1, durationDays: 7, finishedAt: '2026-11-01 10:00:00.000' })
    const eventOnly = await insertTicket(conn, { applicant: USERS.aEmp1, status: TicketStatus.PROVISIONED, currentRound: 1, durationDays: 30 })
    await conn.query(
      'INSERT INTO res_ticket_event (ticket_id, event_type, actor_type, actor_name, created_at) VALUES (?, \'PROVISIONED\', \'SYSTEM\', \'fixture\', \'2026-11-02 08:30:00.250\')',
      [eventOnly],
    )
    const provisioning = await insertTicket(conn, { applicant: USERS.aEmp1, status: TicketStatus.PROVISIONING, currentRound: 1 })
    const failed = await insertTicket(conn, { applicant: USERS.aEmp1, status: TicketStatus.PROVISION_FAILED, currentRound: 1, finishedAt: '2026-11-01 10:00:00.000' })
    const alreadySet = await insertTicket(conn, { applicant: USERS.aEmp1, status: TicketStatus.PROVISIONED, currentRound: 1, finishedAt: '2026-11-01 10:00:00.000', expiresAt: '2030-01-01 00:00:00.000' })

    // 迁移只调用 queryRunner.query，这里用测试连接代替 TypeORM 的 QueryRunner
    const migration = new ResTicketExpiresBackfill1795824000001()
    const runner = { query: (sql: string) => conn.query(sql) } as unknown as QueryRunner

    await migration.up(runner)
    const afterFirstRun = await expiresAtById(conn)
    expect(afterFirstRun).toEqual(new Map([
      [withFinishedAt, '2026-11-08 10:00:00.000'],
      [eventOnly, '2026-12-02 08:30:00.250'],
      [provisioning, null],
      [failed, null],
      [alreadySet, '2030-01-01 00:00:00.000'],
    ]))

    await migration.up(runner)
    expect(await expiresAtById(conn)).toEqual(afterFirstRun)

    await migration.down(runner)
    expect([...(await expiresAtById(conn)).values()]).toEqual([null, null, null, null, null])
    await resetTicketTables(conn)
  })

  it('回退项目自有的四个迁移后只剩上游表结构，再次执行后结构与回退前一致（计划 003 U2）', async () => {
    const before = await structureSnapshot(conn)
    // 快照必须真的含有本计划新增的列与索引，避免两个空快照被判为相等
    expect(before).toEqual(expect.arrayContaining([
      expect.stringContaining('column res_ticket.round_credit '),
      expect.stringContaining('column res_ticket_execution.last_reconciled_at '),
      expect.stringContaining('index res_ticket.idx_res_ticket_dept_status_submitted #4 id '),
      expect.stringContaining('fk res_ticket_event.fk_res_ticket_event_ticket -> res_ticket '),
    ]))
    const upstreamBefore = before.filter(line => !isProjectTableLine(line))
    expect(upstreamBefore.length).toBeGreaterThan(0)

    let rerunOutput = ''
    try {
      for (const name of PROJECT_MIGRATIONS_NEWEST_FIRST)
        expect(runTypeorm(['migration:revert'])).toContain(name)

      const reverted = await structureSnapshot(conn)
      expect(reverted.filter(isProjectTableLine)).toEqual([])
      expect(reverted).toEqual(upstreamBefore)
    }
    finally {
      // 无论上面的断言是否失败，都恢复到最新迁移，不影响之后的测试文件
      rerunOutput = runTypeorm(['migration:run'])
    }
    for (const name of PROJECT_MIGRATIONS_NEWEST_FIRST)
      expect(rerunOutput).toContain(name)
    expect(await structureSnapshot(conn)).toEqual(before)
  })
})
