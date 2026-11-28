import { Inject, Injectable } from '@nestjs/common'
import { InjectRepository } from '@nestjs/typeorm'
import { Repository } from 'typeorm'

import { PagerDto } from '~/common/dto/pager.dto'
import { BusinessException } from '~/common/exceptions/biz.exception'
import { ErrorEnum } from '~/constants/error-code.constant'
import { paginate } from '~/helper/paginate'
import { Pagination } from '~/helper/paginate/pagination'
import { formatToDateTime } from '~/utils/date.util'

import { toCsv } from '../domain/csv'
import { DataScope, TicketActor } from '../domain/ticket-scope'
import { OS_IMAGE_LABELS, SPEC_LABELS, TICKET_STATUS_LABELS } from '../domain/ticket-status'
import { TicketFilterDto } from '../dto/ticket-query.dto'
import { ExportLogEntity } from '../entities/export-log.entity'
import { TicketApprovalEntity } from '../entities/ticket-approval.entity'
import { TicketEntity } from '../entities/ticket.entity'
import { RES_TICKET_CONFIG, ResTicketConfig } from '../resource-ticket.config'
import { TicketQueryService } from './ticket-query.service'

export const EXPORT_HEADERS = [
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
  // 计划 003 KTD6：新列只追加在末尾，既有列的列头与顺序不变
  '到期时间',
]

const APPROVAL_LABELS: Record<string, string> = { APPROVED: '同意', REJECTED: '驳回' }

export interface ExportFile {
  filename: string
  content: string
  rowCount: number
}

export interface ExportLogView {
  id: number
  userId: number
  userName: string
  scope: string
  filters: Record<string, unknown> | null
  rowCount: number
  createdAt: Date
}

function formatTime(value: Date | null | undefined): string {
  return value ? formatToDateTime(value) : ''
}

function labelOf(labels: Record<string, string>, value: string): string {
  return labels[value] ?? value
}

function toRow(ticket: TicketEntity, approval: TicketApprovalEntity | undefined): unknown[] {
  return [
    ticket.id,
    ticket.applicantName,
    ticket.applicantDeptName,
    labelOf(SPEC_LABELS, ticket.spec),
    labelOf(OS_IMAGE_LABELS, ticket.osImage),
    ticket.durationDays,
    ticket.purpose,
    labelOf(TICKET_STATUS_LABELS, ticket.status),
    ticket.currentRound,
    formatTime(ticket.submittedAt),
    approval?.approverName ?? '',
    approval ? labelOf(APPROVAL_LABELS, approval.decision) : '',
    approval?.comment ?? '',
    formatTime(ticket.decidedAt),
    ticket.instanceId ?? '',
    ticket.instanceIp ?? '',
    ticket.lastErrorCode ?? '',
    ticket.lastErrorMessage ?? '',
    formatTime(ticket.finishedAt),
    formatTime(ticket.expiresAt),
  ]
}

/** 只记录实际生效的筛选条件；部门筛选只对全部范围生效（与查询服务一致） */
function effectiveFilters(filters: TicketFilterDto, scope: DataScope): Record<string, unknown> | null {
  const result: Record<string, unknown> = {}
  if (filters.status)
    result.status = filters.status
  if (filters.applicant?.trim())
    result.applicant = filters.applicant.trim()
  if (filters.submittedFrom)
    result.submittedFrom = filters.submittedFrom
  if (filters.submittedTo)
    result.submittedTo = filters.submittedTo
  if (filters.deptId && scope === DataScope.ALL)
    result.deptId = filters.deptId
  return Object.keys(result).length > 0 ? result : null
}

/**
 * CSV 导出（R22）：复用追踪列表的范围与筛选（findExportRows），超过上限返回 2009 且不写日志；
 * 每次成功导出写一条导出日志（KTD12）。
 */
@Injectable()
export class TicketExportService {
  constructor(
    private readonly queries: TicketQueryService,
    @InjectRepository(ExportLogEntity) private readonly logs: Repository<ExportLogEntity>,
    @Inject(RES_TICKET_CONFIG) private readonly config: ResTicketConfig,
  ) {}

  async export(actor: TicketActor, filters: TicketFilterDto): Promise<ExportFile> {
    const scope = this.queries.scopeOf(actor)
    // 导出面向主管与审计；接口权限之外再按范围兜底，本人范围不提供导出
    if (scope === DataScope.SELF)
      throw new BusinessException(ErrorEnum.TICKET_ACTION_FORBIDDEN)

    const { rows, approvals, overflow } = await this.queries.findExportRows(actor, filters, this.config.exportMaxRows)
    if (overflow)
      throw new BusinessException(ErrorEnum.TICKET_EXPORT_TOO_LARGE)

    const content = toCsv(EXPORT_HEADERS, rows.map(row => toRow(row, approvals.get(row.id))))
    await this.logs.insert({
      userId: actor.uid,
      userName: actor.name,
      scope,
      filters: effectiveFilters(filters, scope),
      rowCount: rows.length,
    })
    return { filename: `resource-tickets-${formatToDateTime(undefined, 'YYYYMMDD-HHmmss')}.csv`, content, rowCount: rows.length }
  }

  /** 导出日志只对全部范围（审计员、管理员）开放 */
  async listLogs(actor: TicketActor, pager: PagerDto): Promise<Pagination<ExportLogView>> {
    if (this.queries.scopeOf(actor) !== DataScope.ALL)
      throw new BusinessException(ErrorEnum.TICKET_ACTION_FORBIDDEN)
    const qb = this.logs.createQueryBuilder('l').orderBy('l.id', 'DESC')
    const result = await paginate(qb, { page: pager.page ?? 1, pageSize: pager.pageSize ?? 10 })
    return new Pagination(
      result.items.map(log => ({
        id: log.id,
        userId: log.userId,
        userName: log.userName,
        scope: log.scope,
        filters: log.filters,
        rowCount: log.rowCount,
        createdAt: log.createdAt,
      })),
      result.meta,
    )
  }
}
