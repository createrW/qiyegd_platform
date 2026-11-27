/**
 * 集成测试数据库辅助：只连接隔离环境中的独立测试库 qiyegd_test，与开发库 qiyegd 互不影响。
 * 连接参数来自 dev 容器的 QY_* 环境变量（见根目录 docker-compose.yml）。
 */
import { execFileSync } from 'node:child_process'
import path from 'node:path'

import mysql from 'mysql2/promise'

export const TEST_DB = 'qiyegd_test'
export const BACKEND_ROOT = path.resolve(__dirname, '../..')

/** database 传 null 表示不选库（用于建库） */
export function testDbConnectionOptions(database: string | null = TEST_DB): mysql.ConnectionOptions {
  return {
    host: process.env.QY_DB_HOST || 'mysql',
    port: Number(process.env.QY_DB_PORT || 3306),
    user: 'root',
    password: process.env.QY_DB_PASSWORD,
    database: database ?? undefined,
  }
}

/** 传给子进程（typeorm CLI、seed 脚本）的数据库环境变量，覆盖 .env.development 中的开发库设置 */
export function testDbEnv(): Record<string, string> {
  return {
    DB_HOST: process.env.QY_DB_HOST || 'mysql',
    DB_PORT: process.env.QY_DB_PORT || '3306',
    DB_USERNAME: 'root',
    DB_PASSWORD: process.env.QY_DB_PASSWORD || '',
    DB_DATABASE: TEST_DB,
  }
}

export async function openTestConnection(): Promise<mysql.Connection> {
  return mysql.createConnection(testDbConnectionOptions())
}

/** 使用构建产物中的数据源执行 typeorm CLI（与上游 migration:run 相同的方式），返回标准输出 */
export function runTypeorm(args: string[]): string {
  return execFileSync(
    path.join(BACKEND_ROOT, 'node_modules/.bin/typeorm'),
    ['-d', './dist/config/database.config.js', ...args],
    {
      cwd: BACKEND_ROOT,
      env: { ...process.env, ...testDbEnv(), NODE_ENV: 'development', npm_lifecycle_event: 'typeorm' },
      encoding: 'utf8',
    },
  )
}

/** 按外键顺序清空资源工单与 mock 表，供用例之间隔离数据 */
export async function resetTicketTables(conn: mysql.Connection): Promise<void> {
  for (const table of [
    'res_ticket_event',
    'res_ticket_attempt',
    'res_ticket_execution',
    'res_ticket_approval',
    'res_ticket',
    'res_export_log',
    'mock_cloud_request',
    'mock_cloud_instance',
  ])
    await conn.query(`DELETE FROM \`${table}\``)
}
