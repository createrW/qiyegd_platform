import { Inject, Injectable } from '@nestjs/common'
import { InjectRepository } from '@nestjs/typeorm'
import { Repository, SelectQueryBuilder } from 'typeorm'

import { BusinessException } from '~/common/exceptions/biz.exception'
import { ErrorEnum } from '~/constants/error-code.constant'
import { paginate } from '~/helper/paginate'
import { createPaginationObject } from '~/helper/paginate/create-pagination'
import { Pagination } from '~/helper/paginate/pagination'

import { canSeeTicket, DataScope, hasRole, resolveScope, ROLE_MANAGER, TicketActor } from '../domain/ticket-scope'
import { TicketStatus } from '../domain/ticket-status'
import { TicketFilterDto, TicketQueryDto } from '../dto/ticket-query.dto'
import { TicketApprovalEntity } from '../entities/ticket-approval.entity'
import { TicketAttemptEntity } from '../entities/ticket-attempt.entity'
import { TicketEventEntity } from '../entities/ticket-event.entity'
import { TicketExecutionEntity } from '../entities/ticket-execution.entity'
import { TicketEntity } from '../entities/ticket.entity'
import { RES_TICKET_CONFIG, ResTicketConfig } from '../resource-ticket.config'
import {
  TicketDetailView,
  TicketView,
  toApprovalView,
  toEventViews,
  toExecutionViews,
  toTicketView,
} from './ticket-views'

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, char => `\\${char}`)
}

/** 列表排序：默认按编号倒序（最新在前）；审批队列看待审批时按等待时长，等得最久的在前 */
type ListOrder = 'newest' | 'waitingLongest'

/** 仅日期的“止”条件包含当天全天 */
function endOfDayIfDateOnly(value: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value} 23:59:59.999` : value
}

/**
 * 统一的带范围查询（KTD2）：所有读取入口都必须传入调用者。
 * 列表在 SQL 层按范围过滤，规则与领域函数 canSeeTicket 保持一致；详情先取工单再用 canSeeTicket 判定。
 */
@Injectable()
export class TicketQueryService {
  constructor(
    @InjectRepository(TicketEntity) private readonly tickets: Repository<TicketEntity>,
    @InjectRepository(TicketApprovalEntity) private readonly approvals: Repository<TicketApprovalEntity>,
    @InjectRepository(TicketExecutionEntity) private readonly executions: Repository<TicketExecutionEntity>,
    @InjectRepository(TicketAttemptEntity) private readonly attempts: Repository<TicketAttemptEntity>,
    @InjectRepository(TicketEventEntity) private readonly events: Repository<TicketEventEntity>,
    @Inject(RES_TICKET_CONFIG) private readonly config: ResTicketConfig,
  ) {}

  async listMine(actor: TicketActor, dto: TicketQueryDto): Promise<Pagination<TicketView>> {
    const qb = this.tickets.createQueryBuilder('t').where('t.applicantId = :mineUid', { mineUid: actor.uid })
    this.applyFilters(qb, dto, actor)
    return this.page(qb, dto, actor)
  }

  /** 本部门、他人提交、默认待审批；调用者不是主管时返回空列表 */
  async listApprovals(actor: TicketActor, dto: TicketQueryDto): Promise<Pagination<TicketView>> {
    if (!hasRole(actor, ROLE_MANAGER) || actor.deptId === null || actor.deptId === undefined)
      return this.emptyPage(dto)
    const qb = this.tickets
      .createQueryBuilder('t')
      .where('t.applicantDeptId = :approvalDeptId', { approvalDeptId: actor.deptId })
      .andWhere('t.applicantId <> :approvalUid', { approvalUid: actor.uid })
    const status = dto.status ?? TicketStatus.PENDING_APPROVAL
    this.applyFilters(qb, { ...dto, status, deptId: undefined }, actor)
    // 计划 003 KTD7：只在看待审批时按等待时长排序（先提交的在前），其他状态维持编号倒序
    return this.page(qb, dto, actor, status === TicketStatus.PENDING_APPROVAL ? 'waitingLongest' : 'newest')
  }

  async listTrack(actor: TicketActor, dto: TicketQueryDto): Promise<Pagination<TicketView>> {
    const qb = this.tickets.createQueryBuilder('t')
    this.applyScope(qb, actor)
    this.applyFilters(qb, dto, actor)
    return this.page(qb, dto, actor)
  }

  /** 读取一张对调用者可见的工单；范围外与不存在都返回 2001，避免泄露存在性 */
  async findVisible(actor: TicketActor, id: number): Promise<TicketEntity> {
    const ticket = await this.tickets.findOneBy({ id })
    if (!ticket || !canSeeTicket(actor, ticket))
      throw new BusinessException(ErrorEnum.TICKET_NOT_FOUND)
    return ticket
  }

  async getDetail(actor: TicketActor, id: number): Promise<TicketDetailView> {
    const ticket = await this.findVisible(actor, id)
    const [approval, executions, attempts, events] = await Promise.all([
      this.approvals.findOneBy({ ticketId: ticket.id }),
      this.executions.find({ where: { ticketId: ticket.id }, order: { roundNo: 'ASC' } }),
      this.attempts.find({ where: { ticketId: ticket.id }, order: { id: 'ASC' } }),
      this.events.find({ where: { ticketId: ticket.id }, order: { id: 'ASC' } }),
    ])
    return {
      ticket: toTicketView(ticket, actor, this.config.maxRounds),
      approval: toApprovalView(approval),
      executions: toExecutionViews(executions, attempts),
      events: toEventViews(events),
    }
  }

  /** 导出行：与追踪列表同范围同筛选；多取一行用于判断是否超过上限 */
  async findExportRows(actor: TicketActor, filters: TicketFilterDto, limit: number): Promise<{ rows: TicketEntity[], approvals: Map<number, TicketApprovalEntity>, overflow: boolean }> {
    const qb = this.tickets.createQueryBuilder('t')
    this.applyScope(qb, actor)
    this.applyFilters(qb, filters, actor)
    const found = await qb.orderBy('t.id', 'DESC').take(limit + 1).getMany()
    const rows = found.slice(0, limit)
    const approvals = new Map<number, TicketApprovalEntity>()
    if (rows.length > 0) {
      const list = await this.approvals
        .createQueryBuilder('a')
        .where('a.ticketId IN (:...ids)', { ids: rows.map(row => row.id) })
        .getMany()
      for (const approval of list)
        approvals.set(approval.ticketId, approval)
    }
    return { rows, approvals, overflow: found.length > limit }
  }

  scopeOf(actor: TicketActor): DataScope {
    return resolveScope(actor.roles)
  }

  /** 追踪页部门筛选的选项来源（仅全部范围的调用者使用，不要求上游部门接口权限） */
  async listDepartments(): Promise<{ id: number, name: string }[]> {
    const rows: { id: number, name: string }[] = await this.tickets.manager.query(
      'SELECT id, name FROM sys_dept ORDER BY orderNo ASC, id ASC',
    )
    return rows.map(row => ({ id: Number(row.id), name: row.name }))
  }

  private applyScope(qb: SelectQueryBuilder<TicketEntity>, actor: TicketActor): void {
    switch (resolveScope(actor.roles)) {
      case DataScope.ALL:
        return
      case DataScope.DEPT:
        if (actor.deptId !== null && actor.deptId !== undefined) {
          qb.andWhere('(t.applicantId = :scopeUid OR t.applicantDeptId = :scopeDeptId)', { scopeUid: actor.uid, scopeDeptId: actor.deptId })
          return
        }
        qb.andWhere('t.applicantId = :scopeUid', { scopeUid: actor.uid })
        return
      default:
        qb.andWhere('t.applicantId = :scopeUid', { scopeUid: actor.uid })
    }
  }

  private applyFilters(qb: SelectQueryBuilder<TicketEntity>, filters: TicketFilterDto, actor: TicketActor): void {
    if (filters.status)
      qb.andWhere('t.status = :fStatus', { fStatus: filters.status })
    if (filters.applicant?.trim())
      qb.andWhere('t.applicantName LIKE :fApplicant', { fApplicant: `%${escapeLike(filters.applicant.trim())}%` })
    if (filters.submittedFrom)
      qb.andWhere('t.submittedAt >= :fFrom', { fFrom: filters.submittedFrom })
    if (filters.submittedTo)
      qb.andWhere('t.submittedAt <= :fTo', { fTo: endOfDayIfDateOnly(filters.submittedTo) })
    // 部门筛选只对全部范围生效；其他范围传入时忽略，范围由 applyScope 决定
    if (filters.deptId && resolveScope(actor.roles) === DataScope.ALL)
      qb.andWhere('t.applicantDeptId = :fDeptId', { fDeptId: filters.deptId })
  }

  /**
   * 服务端分页，排序完全由这里决定（前端不在当前页内重排）。等待时长排序按提交时间升序、同一时间按编号升序，
   * 排序键唯一，翻页时不重复不遗漏；复合索引 (applicant_dept_id, status, submitted_at, id) 服务于审批队列（计划 003 KTD7）。
   */
  private async page(qb: SelectQueryBuilder<TicketEntity>, dto: TicketQueryDto, actor: TicketActor, order: ListOrder = 'newest'): Promise<Pagination<TicketView>> {
    if (order === 'waitingLongest')
      qb.orderBy('t.submittedAt', 'ASC').addOrderBy('t.id', 'ASC')
    else
      qb.orderBy('t.id', 'DESC')
    const result = await paginate(qb, { page: dto.page ?? 1, pageSize: dto.pageSize ?? 10 })
    return new Pagination(result.items.map(ticket => toTicketView(ticket, actor, this.config.maxRounds)), result.meta)
  }

  private emptyPage(dto: TicketQueryDto): Pagination<TicketView> {
    return createPaginationObject<TicketView>({ items: [], totalItems: 0, currentPage: dto.page ?? 1, limit: dto.pageSize ?? 10 })
  }
}
