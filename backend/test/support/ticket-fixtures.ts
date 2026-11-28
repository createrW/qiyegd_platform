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
  roundCredit?: number
  durationDays?: number
  /** 时间字段用数据库可解析的字符串（如 '2026-11-01 10:00:00.000'），避免时区换算 */
  finishedAt?: string | null
  expiresAt?: string | null
}

export async function insertTicket(conn: mysql.Connection, fixture: TicketFixture): Promise<number> {
  const { applicant } = fixture
  const [result] = await conn.query<mysql.ResultSetHeader>(
    'INSERT INTO res_ticket (applicant_id, applicant_name, applicant_dept_id, applicant_dept_name, resource_type, spec, os_image, duration_days, purpose, status, client_request_id, client_request_hash, current_round, round_credit, submitted_at, finished_at, expires_at) '
    + 'VALUES (?, ?, ?, ?, \'DEV_VM\', \'small\', \'debian-12\', ?, ?, ?, ?, \'fixture\', ?, ?, NOW(3), ?, ?)',
    [
      applicant.uid,
      applicant.name,
      applicant.deptId,
      DEPT_NAMES[applicant.deptId] ?? '未知部门',
      fixture.durationDays ?? 7,
      fixture.purpose ?? '集成测试夹具',
      fixture.status ?? TicketStatus.PENDING_APPROVAL,
      randomUUID(),
      fixture.currentRound ?? 0,
      fixture.roundCredit ?? 0,
      fixture.finishedAt ?? null,
      fixture.expiresAt ?? null,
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

export interface ExecutionFixture {
  ticketId: number
  roundNo?: number
  status?: string
  maxAttempts?: number
  failedAttempts?: number
  leaseOwner?: string | null
  /** 租约到期时间相对数据库当前时间的偏移（毫秒）；null 表示无租约 */
  leaseOffsetMs?: number | null
}

/** 写入执行轮次，并设为工单的当前轮次 */
export async function insertExecution(conn: mysql.Connection, fixture: ExecutionFixture): Promise<number> {
  const leaseOffsetMs = fixture.leaseOffsetMs ?? null
  const [result] = await conn.query<mysql.ResultSetHeader>(
    'INSERT INTO res_ticket_execution (ticket_id, round_no, `trigger`, triggered_by, triggered_by_name, status, max_attempts, failed_attempts, lease_owner, lease_until, queued_at) '
    + 'VALUES (?, ?, \'APPROVAL\', ?, ?, ?, ?, ?, ?, IF(? IS NULL, NULL, DATE_ADD(NOW(3), INTERVAL ? MICROSECOND)), NOW(3))',
    [
      fixture.ticketId,
      fixture.roundNo ?? 1,
      USERS.aMgr.uid,
      USERS.aMgr.name,
      fixture.status ?? 'QUEUED',
      fixture.maxAttempts ?? 3,
      fixture.failedAttempts ?? 0,
      fixture.leaseOwner ?? null,
      leaseOffsetMs,
      leaseOffsetMs === null ? 0 : leaseOffsetMs * 1000,
    ],
  )
  const executionId = result.insertId
  await conn.query('UPDATE res_ticket_execution SET job_id = ? WHERE id = ?', [`exec-${executionId}`, executionId])
  await conn.query('UPDATE res_ticket SET current_execution_id = ? WHERE id = ?', [executionId, fixture.ticketId])
  return executionId
}

/** 已审批、处于开通中的工单及其第 1 轮执行（QUEUED） */
export async function insertProvisioningTicket(
  conn: mysql.Connection,
  applicant: TicketFixture['applicant'] = USERS.aEmp1,
): Promise<{ ticketId: number, executionId: number }> {
  const ticketId = await insertTicket(conn, { applicant, status: TicketStatus.PROVISIONING, currentRound: 1 })
  const executionId = await insertExecution(conn, { ticketId })
  return { ticketId, executionId }
}

/** 写入一条尝试记录（用于构造遗留的执行中尝试） */
export async function insertAttempt(
  conn: mysql.Connection,
  fixture: { executionId: number, ticketId: number, attemptNo: number, status: string, workerId: string, roundNo?: number },
): Promise<number> {
  const [result] = await conn.query<mysql.ResultSetHeader>(
    'INSERT INTO res_ticket_attempt (execution_id, ticket_id, round_no, attempt_no, status, worker_id, job_attempts_made, started_at) '
    + 'VALUES (?, ?, ?, ?, ?, ?, 0, DATE_SUB(NOW(3), INTERVAL 10 SECOND))',
    [fixture.executionId, fixture.ticketId, fixture.roundNo ?? 1, fixture.attemptNo, fixture.status, fixture.workerId],
  )
  return result.insertId
}
