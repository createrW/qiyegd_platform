/**
 * 验收与演示：切换并复位模拟云模式（经管理员调用上游“参数配置”接口），以及按模拟云日志计数断言。
 * 模式是全局状态，验收必须串行执行，切换过模式的用例在结束时复位为 success。
 */
import Bull from 'bull'
import mysql from 'mysql2/promise'

import { MOCK_MODE_PARAM_KEY } from '~/modules/mock-cloud/mock-cloud.constants'
import { DEFAULT_PROVISION_QUEUE_PREFIX, PROVISION_QUEUE, ProvisionJobData } from '~/modules/resource-ticket/resource-ticket.constants'

import { ApiClient } from './api-client'

export type MockMode = 'success' | 'fail' | 'timeout' | 'flaky' | 'unauthorized' | 'unprocessable'

export async function setMockMode(admin: ApiClient, mode: MockMode): Promise<void> {
  const list = await admin.get<{ items: { id: number, name: string, key: string, value: string, remark?: string }[] }>('/system/param-config?page=1&pageSize=100')
  const row = list.data?.items?.find(item => item.key === MOCK_MODE_PARAM_KEY)
  if (!row)
    throw new Error(`参数配置中缺少 ${MOCK_MODE_PARAM_KEY}（迁移未执行？）`)
  if (row.value === mode)
    return
  const updated = await admin.post(`/system/param-config/${row.id}`, { name: row.name, key: row.key, value: mode, remark: row.remark ?? undefined })
  if (updated.code !== 200)
    throw new Error(`切换模拟云模式失败：${updated.code} ${updated.message}`)
}

/** 运行中栈的业务库（隔离环境内为 qiyegd） */
export async function openStackDb(): Promise<mysql.Connection> {
  return mysql.createConnection({
    host: process.env.QY_DB_HOST || 'mysql',
    port: Number(process.env.QY_DB_PORT || 3306),
    user: 'root',
    password: process.env.QY_DB_PASSWORD,
    database: process.env.ACCEPTANCE_DB || 'qiyegd',
  })
}

export interface MockCounts {
  instances: number
  outcomes: string[]
}

export async function mockCounts(conn: mysql.Connection, ticketId: number): Promise<MockCounts> {
  const key = `ticket-${ticketId}`
  const [instances] = await conn.query<mysql.RowDataPacket[]>('SELECT COUNT(*) AS n FROM mock_cloud_instance WHERE idempotency_key = ?', [key])
  const [requests] = await conn.query<mysql.RowDataPacket[]>('SELECT outcome FROM mock_cloud_request WHERE idempotency_key = ? ORDER BY id', [key])
  return { instances: Number(instances[0].n), outcomes: requests.map(row => row.outcome) }
}

export async function countRows(conn: mysql.Connection, table: string, ticketId: number): Promise<number> {
  const [rows] = await conn.query<mysql.RowDataPacket[]>(`SELECT COUNT(*) AS n FROM \`${table}\` WHERE ticket_id = ?`, [ticketId])
  return Number(rows[0].n)
}

/** 运行中栈的开通队列（与 api / worker 相同的 Redis 库与前缀） */
export function openProvisionQueue(): Bull.Queue<ProvisionJobData> {
  return new Bull<ProvisionJobData>(PROVISION_QUEUE, {
    prefix: process.env.RES_QUEUE_PREFIX || DEFAULT_PROVISION_QUEUE_PREFIX,
    redis: {
      host: process.env.QY_REDIS_HOST || 'redis',
      port: Number(process.env.QY_REDIS_PORT || 6379),
      password: process.env.QY_REDIS_PASSWORD,
      db: Number(process.env.ACCEPTANCE_REDIS_DB || 0),
    },
  })
}
