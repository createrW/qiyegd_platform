/**
 * U6：CSV 导出与导出日志（真实 MySQL，qiyegd_test）。
 */
import { TestingModule } from '@nestjs/testing'
import mysql from 'mysql2/promise'

import { BusinessException } from '~/common/exceptions/biz.exception'
import { TICKET_STATUS_LABELS, TicketStatus } from '~/modules/resource-ticket/domain/ticket-status'
import { TicketFilterDto } from '~/modules/resource-ticket/dto/ticket-query.dto'
import { TicketActorService } from '~/modules/resource-ticket/services/ticket-actor.service'
import { EXPORT_HEADERS, TicketExportService } from '~/modules/resource-ticket/services/ticket-export.service'
import { TicketQueryService } from '~/modules/resource-ticket/services/ticket-query.service'

import { createTicketTestingModule } from '../support/test-app'
import { openTestConnection, resetTicketTables } from '../support/test-db'
import { insertTicket, USERS } from '../support/ticket-fixtures'

const EXPORT_MAX_ROWS = 4
const TRICKY_PURPOSE = '=HYPERLINK("http://evil.example","点我"),逗号\n换行'

/** 最小 RFC 4180 解析：双引号包裹、内部引号加倍、单元格内可含逗号与换行 */
function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        cell += '"'
        i++
      }
      else if (char === '"') {
        quoted = false
      }
      else {
        cell += char
      }
    }
    else if (char === '"') {
      quoted = true
    }
    else if (char === ',') {
      row.push(cell)
      cell = ''
    }
    else if (char === '\r' && text[i + 1] === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
      i++
    }
    else {
      cell += char
    }
  }
  if (cell || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  return rows
}

async function codeOf(promise: Promise<unknown>): Promise<number> {
  try {
    await promise
    return 0
  }
  catch (error) {
    if (error instanceof BusinessException)
      return error.getErrorCode()
    throw error
  }
}

describe('CSV 导出与导出日志（U6）', () => {
  let moduleRef: TestingModule
  let conn: mysql.Connection
  let actors: TicketActorService
  let queries: TicketQueryService
  let exportsService: TicketExportService
  const ids: Record<string, number> = {}

  const actorOf = (user: { uid: number }) => actors.resolve({ uid: user.uid })
  const sorted = (values: number[]) => [...values].sort((a, b) => a - b)

  async function exportRows(user: { uid: number }, filters: TicketFilterDto = {}) {
    const file = await exportsService.export(await actorOf(user), filters)
    expect(file.content.startsWith('﻿')).toBe(true)
    const [headers, ...rows] = parseCsv(file.content.slice(1))
    expect(headers).toEqual(EXPORT_HEADERS)
    return { file, rows, ids: sorted(rows.map(row => Number(row[0]))) }
  }

  async function exportLogs(): Promise<mysql.RowDataPacket[]> {
    const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT * FROM res_export_log ORDER BY id')
    return rows
  }

  async function setSubmittedAt(id: number, value: string): Promise<void> {
    await conn.query('UPDATE res_ticket SET submitted_at = ? WHERE id = ?', [value, id])
  }

  beforeAll(async () => {
    conn = await openTestConnection()
    moduleRef = await createTicketTestingModule(
      [TicketActorService, TicketQueryService, TicketExportService],
      { config: { exportMaxRows: EXPORT_MAX_ROWS } },
    )
    actors = moduleRef.get(TicketActorService)
    queries = moduleRef.get(TicketQueryService)
    exportsService = moduleRef.get(TicketExportService)
  })

  beforeEach(async () => {
    await resetTicketTables(conn)
    ids.aEmp1Tricky = await insertTicket(conn, { applicant: USERS.aEmp1, purpose: TRICKY_PURPOSE })
    ids.aEmp2Provisioned = await insertTicket(conn, { applicant: USERS.aEmp2, status: TicketStatus.PROVISIONED, currentRound: 1 })
    ids.aMgrPending = await insertTicket(conn, { applicant: USERS.aMgr })
    ids.bEmp1Pending = await insertTicket(conn, { applicant: USERS.bEmp1 })
    await setSubmittedAt(ids.aEmp1Tricky, '2026-11-20 10:00:00')
    await setSubmittedAt(ids.aEmp2Provisioned, '2026-11-25 09:00:00')
    await setSubmittedAt(ids.aMgrPending, '2026-11-26 18:30:00')
    await setSubmittedAt(ids.bEmp1Pending, '2026-11-26 08:00:00')
    await conn.query(
      'INSERT INTO res_ticket_approval (ticket_id, approver_id, approver_name, approver_dept_id, decision, comment, ticket_version) VALUES (?, ?, ?, ?, \'APPROVED\', \'同意开通\', 1)',
      [ids.aEmp2Provisioned, USERS.aMgr.uid, USERS.aMgr.name, USERS.aMgr.deptId],
    )
  })

  afterAll(async () => {
    await resetTicketTables(conn)
    await conn.end()
    await moduleRef.close()
  })

  it('covers AE1：A 主管导出的 CSV 只含 A 部门工单；审计员导出含两部门工单', async () => {
    const aMgr = await exportRows(USERS.aMgr)
    expect(aMgr.ids).toEqual(sorted([ids.aEmp1Tricky, ids.aEmp2Provisioned, ids.aMgrPending]))
    expect(new Set(aMgr.rows.map(row => row[2]))).toEqual(new Set(['研发一部（A）']))

    const auditor = await exportRows(USERS.auditor)
    expect(auditor.ids).toEqual(sorted(Object.values(ids)))
  })

  it('covers AE12：每次导出新增一条导出日志，行数与 CSV 数据行一致', async () => {
    const first = await exportRows(USERS.aMgr)
    const second = await exportRows(USERS.auditor, { status: TicketStatus.PENDING_APPROVAL })

    const logs = await exportLogs()
    expect(logs).toHaveLength(2)
    expect(logs[0]).toMatchObject({ user_id: USERS.aMgr.uid, user_name: USERS.aMgr.name, scope: 'DEPT', row_count: first.rows.length, filters: null })
    expect(logs[1]).toMatchObject({ user_id: USERS.auditor.uid, scope: 'ALL', row_count: second.rows.length, filters: { status: TicketStatus.PENDING_APPROVAL } })
    expect(first.file.rowCount).toBe(first.rows.length)
  })

  it('covers AE12：员工（本人范围）调用导出返回 2004，不写导出日志', async () => {
    expect(await codeOf(exportsService.export(await actorOf(USERS.aEmp1), {}))).toBe(2004)
    expect(await exportLogs()).toHaveLength(0)
  })

  it('筛选条件（状态、时间范围、申请人、部门）与追踪列表结果一致，部门筛选不能扩大主管范围', async () => {
    const cases: { user: { uid: number }, filters: TicketFilterDto }[] = [
      { user: USERS.auditor, filters: { status: TicketStatus.PENDING_APPROVAL } },
      { user: USERS.auditor, filters: { submittedFrom: '2026-11-25', submittedTo: '2026-11-26' } },
      { user: USERS.auditor, filters: { deptId: USERS.bEmp1.deptId } },
      { user: USERS.auditor, filters: { applicant: '张' } },
      { user: USERS.aMgr, filters: { deptId: USERS.bEmp1.deptId } },
      { user: USERS.aMgr, filters: { submittedTo: '2026-11-25' } },
    ]
    for (const { user, filters } of cases) {
      const track = await queries.listTrack(await actorOf(user), { page: 1, pageSize: 100, ...filters })
      const exported = await exportRows(user, filters)
      expect({ filters, ids: exported.ids }).toEqual({ filters, ids: sorted(track.items.map(item => item.id)) })
    }
    const aMgrWithBDept = await exportRows(USERS.aMgr, { deptId: USERS.bEmp1.deptId })
    expect(aMgrWithBDept.ids).not.toContain(ids.bEmp1Pending)
    expect((await exportLogs()).at(-1).filters).toBeNull()
  })

  it('含公式前缀、逗号、换行与引号的用途说明被正确转义；状态与审批列使用中文标签', async () => {
    const { file, rows } = await exportRows(USERS.aMgr)
    const tricky = rows.find(row => Number(row[0]) === ids.aEmp1Tricky)
    expect(tricky[6]).toBe(`'${TRICKY_PURPOSE}`)
    expect(file.content).toContain('"\'=HYPERLINK(""http://evil.example"",""点我""),逗号\n换行"')

    const provisioned = rows.find(row => Number(row[0]) === ids.aEmp2Provisioned)
    expect(provisioned[7]).toBe(TICKET_STATUS_LABELS[TicketStatus.PROVISIONED])
    expect(provisioned.slice(10, 13)).toEqual([USERS.aMgr.name, '同意', '同意开通'])
  })

  it('超过行数上限返回 2009 且不写导出日志', async () => {
    await insertTicket(conn, { applicant: USERS.bEmp1 })
    expect(await codeOf(exportsService.export(await actorOf(USERS.auditor), {}))).toBe(2009)
    expect(await exportLogs()).toHaveLength(0)
    // 主管范围内只有 3 张，未超过上限
    expect((await exportRows(USERS.aMgr)).rows).toHaveLength(3)
  })

  it('导出日志只对全部范围开放：审计员可查看，主管返回 2004', async () => {
    await exportRows(USERS.aMgr)
    const page = await exportsService.listLogs(await actorOf(USERS.auditor), { page: 1, pageSize: 10 })
    expect(page.items).toHaveLength(1)
    expect(page.items[0]).toMatchObject({ userId: USERS.aMgr.uid, userName: USERS.aMgr.name, scope: 'DEPT', rowCount: 3 })
    expect(await codeOf(exportsService.listLogs(await actorOf(USERS.aMgr), { page: 1, pageSize: 10 }))).toBe(2004)
  })

  it('计划 003 KTD6：末列为“到期时间”，既有列的列头与顺序不变；只有已开通的工单有到期时间', async () => {
    await conn.query('UPDATE res_ticket SET finished_at = ?, expires_at = ? WHERE id = ?', ['2026-11-25 10:00:00.000', '2026-12-02 10:00:00.000', ids.aEmp2Provisioned])
    const file = await exportsService.export(await actorOf(USERS.auditor), {})
    const [headers, ...rows] = parseCsv(file.content.slice(1))
    expect(headers).toEqual([
      '工单编号',
      '申请人',
      '申请部门',
      '规格',
      '操作系统镜像',
      '使用天数',
      '用途说明',
      '状态',
      '当前轮次',
      '提交时间',
      '审批人',
      '审批结论',
      '审批意见',
      '审批时间',
      '实例 ID',
      '实例 IP',
      '最近错误码',
      '最近错误信息',
      '完成时间',
      '到期时间',
    ])
    const lastCellOf = (id: number) => rows.find(row => Number(row[0]) === id)!.at(-1)
    expect(lastCellOf(ids.aEmp2Provisioned)).toBe('2026-12-02 10:00:00')
    for (const id of [ids.aEmp1Tricky, ids.aMgrPending, ids.bEmp1Pending])
      expect(lastCellOf(id)).toBe('')
  })
})
