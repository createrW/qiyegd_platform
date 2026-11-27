/**
 * 演示数据：A/B 两个演示部门与 6 个演示账号（KTD15）。
 *
 * - 只在 NODE_ENV 明确为 development 或 test 时执行，其他取值（含未设置）一律拒绝，避免把已知口令带进真实环境。
 * - 依赖结构性种子迁移已写入的角色 100–102；以固定 id 幂等写入，可重复执行。
 * - `--clean` 删除演示用户（其角色绑定随用户级联删除）与演示部门。
 *
 * 用法（在隔离环境 dev 容器内）：NODE_ENV=development pnpm seed:demo [--clean]
 */
import { createHash } from 'node:crypto'
import path from 'node:path'

import dotenv from 'dotenv'
import mysql from 'mysql2/promise'

export const DEMO_PASSWORD = 'Qy123456'

export const DEMO_DEPTS = [
  { id: 100, name: '资源中台演示', parentId: null as number | null, mpath: '100.', orderNo: 100 },
  { id: 101, name: '研发一部（A）', parentId: 100, mpath: '100.101.', orderNo: 1 },
  { id: 102, name: '研发二部（B）', parentId: 100, mpath: '100.102.', orderNo: 2 },
]

/** 角色：100 res_employee、101 res_manager、102 res_auditor（由迁移 ResTicketSeed1795737600001 写入） */
export const DEMO_USERS = [
  { id: 200, username: 'a_emp1', nickname: '张三', deptId: 101, roleIds: [100] },
  { id: 201, username: 'a_emp2', nickname: '李四', deptId: 101, roleIds: [100] },
  { id: 202, username: 'a_mgr', nickname: '王经理', deptId: 101, roleIds: [100, 101] },
  { id: 203, username: 'b_emp1', nickname: '赵六', deptId: 102, roleIds: [100] },
  { id: 204, username: 'b_mgr', nickname: '钱经理', deptId: 102, roleIds: [100, 101] },
  { id: 205, username: 'auditor', nickname: '孙审计', deptId: 100, roleIds: [102] },
]

const REQUIRED_ROLE_IDS = [100, 101, 102]

const md5 = (value: string) => createHash('md5').update(value).digest('hex')

/** 固定盐：由用户名派生（32 位），保证重复执行时口令哈希不变 */
export function demoSalt(username: string): string {
  return createHash('sha256').update(`qiyegd-demo:${username}`).digest('hex').slice(0, 32)
}

/** 与上游一致的口令算法：md5(明文 + psalt) */
export function demoPasswordHash(username: string): string {
  return md5(`${DEMO_PASSWORD}${demoSalt(username)}`)
}

export function assertSeedAllowed(nodeEnv: string | undefined): void {
  if (nodeEnv !== 'development' && nodeEnv !== 'test') {
    throw new Error(
      `[seed:demo] 拒绝执行：NODE_ENV=${nodeEnv ?? '(未设置)'}。演示账号使用公开口令，只允许在 development 或 test 环境写入。`,
    )
  }
}

export async function seedDemo(conn: mysql.Connection): Promise<void> {
  const [roles] = await conn.query<mysql.RowDataPacket[]>(
    'SELECT `id` FROM `sys_role` WHERE `id` IN (?)',
    [REQUIRED_ROLE_IDS],
  )
  if (roles.length !== REQUIRED_ROLE_IDS.length)
    throw new Error('[seed:demo] 缺少资源工单角色（100–102），请先执行数据库迁移')

  for (const dept of DEMO_DEPTS) {
    await conn.query(
      'INSERT INTO `sys_dept` (`id`, `name`, `orderNo`, `mpath`, `parentId`) VALUES (?, ?, ?, ?, ?) '
      + 'ON DUPLICATE KEY UPDATE `name` = VALUES(`name`), `orderNo` = VALUES(`orderNo`), `mpath` = VALUES(`mpath`), `parentId` = VALUES(`parentId`)',
      [dept.id, dept.name, dept.orderNo, dept.mpath, dept.parentId],
    )
  }

  for (const user of DEMO_USERS) {
    await conn.query(
      'INSERT INTO `sys_user` (`id`, `username`, `password`, `psalt`, `nickname`, `status`, `dept_id`, `remark`) VALUES (?, ?, ?, ?, ?, 1, ?, ?) '
      + 'ON DUPLICATE KEY UPDATE `password` = VALUES(`password`), `psalt` = VALUES(`psalt`), `nickname` = VALUES(`nickname`), `status` = 1, `dept_id` = VALUES(`dept_id`)',
      [user.id, user.username, demoPasswordHash(user.username), demoSalt(user.username), user.nickname, user.deptId, '资源工单演示账号'],
    )
    for (const roleId of user.roleIds)
      await conn.query('INSERT IGNORE INTO `sys_user_roles` (`user_id`, `role_id`) VALUES (?, ?)', [user.id, roleId])
  }
}

export async function cleanDemo(conn: mysql.Connection): Promise<void> {
  const userIds = DEMO_USERS.map(user => user.id)
  // sys_user_roles 对 sys_user 的外键为 ON DELETE CASCADE，显式删除以免依赖上游约束
  await conn.query('DELETE FROM `sys_user_roles` WHERE `user_id` IN (?)', [userIds])
  await conn.query('DELETE FROM `sys_user` WHERE `id` IN (?)', [userIds])
  await conn.query('DELETE FROM `sys_dept` WHERE `id` IN (?) ORDER BY `id` DESC', [DEMO_DEPTS.map(dept => dept.id)])
}

export function loadEnvFiles(cwd: string = process.cwd()): void {
  dotenv.config({ path: path.join(cwd, `.env.${process.env.NODE_ENV}`) })
  dotenv.config({ path: path.join(cwd, '.env') })
}

export async function connectFromEnv(database = process.env.DB_DATABASE): Promise<mysql.Connection> {
  return mysql.createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USERNAME,
    password: process.env.DB_PASSWORD,
    database,
  })
}

async function main(): Promise<void> {
  assertSeedAllowed(process.env.NODE_ENV)
  loadEnvFiles()
  const conn = await connectFromEnv()
  try {
    if (process.argv.includes('--clean')) {
      await cleanDemo(conn)
      console.log('[seed:demo] 已删除演示用户、角色绑定与演示部门')
      return
    }
    await seedDemo(conn)
    console.log(`[seed:demo] 已写入演示部门与账号（统一口令 ${DEMO_PASSWORD}，仅限本机）：`)
    console.table(DEMO_USERS.map(({ username, nickname, deptId, roleIds }) => ({ username, nickname, deptId, roleIds: roleIds.join('/') })))
  }
  finally {
    await conn.end()
  }
}

if (require.main === module) {
  main().catch((error: Error) => {
    console.error(error.message)
    process.exit(1)
  })
}
