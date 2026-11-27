/**
 * 工单夹具：直接写库构造指定状态的工单，用于范围、查询与执行链路的集成测试。
 * 演示账号与部门由 global-setup 中的 seedDemo 写入（A=101、B=102）。
 */
import { randomUUID } from 'node:crypto'

import mysql from 'mysql2/promise'

import { TicketStatus } from '~/modules/resource-ticket/domain/ticket-status'

export const USERS = {
  aEmp1: { uid: 200, name: '张三', deptId: 101 },
  aEmp2: { uid: 201, name: '李四', deptId: 101 },
  aMgr: { uid: 202, name: '王经理', deptId: 101 },
  bEmp1: { uid: 203, name: '赵六', deptId: 102 },
  bMgr: { uid: 204, name: '钱经理', deptId: 102 },
  auditor: { uid: 205, name: '孙审计', deptId: 100 },
  admin: { uid: 1, name: 'bqy', deptId: 1 },
} as const

const DEPT_NAMES: Record<number, string> = { 100: '资源中台演示', 101: '研发一部（A）', 102: '研发二部（B）', 1: '华东分部' }

export interface TicketFixture {
  applicant: { uid: number, name: string, deptId: number }
  status?: TicketStatus
  purpose?: string
  currentRound?: number
}

export async function insertTicket(conn: mysql.Connection, fixture: TicketFixture): Promise<number> {
  const { applicant } = fixture
  const [result] = await conn.query<mysql.ResultSetHeader>(
    'INSERT INTO res_ticket (applicant_id, applicant_name, applicant_dept_id, applicant_dept_name, resource_type, spec, os_image, duration_days, purpose, status, client_request_id, client_request_hash, current_round, submitted_at) '
    + 'VALUES (?, ?, ?, ?, \'DEV_VM\', \'small\', \'debian-12\', 7, ?, ?, ?, \'fixture\', ?, NOW(3))',
    [
      applicant.uid,
      applicant.name,
      applicant.deptId,
      DEPT_NAMES[applicant.deptId] ?? '未知部门',
      fixture.purpose ?? '集成测试夹具',
      fixture.status ?? TicketStatus.PENDING_APPROVAL,
      randomUUID(),
      fixture.currentRound ?? 0,
    ],
  )
  return result.insertId
}

export async function insertEvent(conn: mysql.Connection, ticketId: number, eventType: string): Promise<number> {
  const [result] = await conn.query<mysql.ResultSetHeader>(
    'INSERT INTO res_ticket_event (ticket_id, event_type, actor_type, actor_name) VALUES (?, ?, \'SYSTEM\', \'fixture\')',
    [ticketId, eventType],
  )
  return result.insertId
}
