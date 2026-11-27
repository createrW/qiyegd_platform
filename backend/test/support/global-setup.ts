/**
 * 集成测试全局准备：创建 qiyegd_test 库 → 用构建产物执行全部迁移 → 写入演示部门与账号。
 * 依赖 `nest build`（test:integration 脚本会先构建）。
 */
import mysql from 'mysql2/promise'

import { seedDemo } from '../../scripts/seed-demo'
import { openTestConnection, runTypeorm, TEST_DB, testDbConnectionOptions } from './test-db'

export default async function globalSetup(): Promise<void> {
  const admin = await mysql.createConnection(testDbConnectionOptions(null))
  await admin.query(`CREATE DATABASE IF NOT EXISTS \`${TEST_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`)
  await admin.end()

  runTypeorm(['migration:run'])

  const conn = await openTestConnection()
  try {
    await seedDemo(conn)
  }
  finally {
    await conn.end()
  }
}
