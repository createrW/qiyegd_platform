import { Body, Controller, Get, Inject, Post, Put, Query, Res, UseInterceptors } from '@nestjs/common'
import { ApiOperation, ApiTags } from '@nestjs/swagger'
import { Throttle } from '@nestjs/throttler'
import { FastifyReply } from 'fastify'

import { Bypass } from '~/common/decorators/bypass.decorator'
import { IdParam } from '~/common/decorators/id-param.decorator'
import { ApiSecurityAuth } from '~/common/decorators/swagger.decorator'
import { PagerDto } from '~/common/dto/pager.dto'
import { ErrorEnum } from '~/constants/error-code.constant'
import { envNumber } from '~/global/env'
import { Pagination } from '~/helper/paginate/pagination'
import { AllowAnon } from '~/modules/auth/decorators/allow-anon.decorator'
import { AuthUser } from '~/modules/auth/decorators/auth-user.decorator'
import { definePermission, Perm } from '~/modules/auth/decorators/permission.decorator'

import { evaluateSubmit } from './domain/allowed-actions'
import { DataScope, resolveScope } from './domain/ticket-scope'
import {
  ATTEMPT_STATUS_LABELS,
  EVENT_TYPE_LABELS,
  EXECUTION_STATUS_LABELS,
  OS_IMAGE_LABELS,
  SPEC_LABELS,
  TICKET_STATUS_LABELS,
} from './domain/ticket-status'
import { CreateTicketDto } from './dto/create-ticket.dto'
import { ApproveTicketDto, RejectTicketDto } from './dto/decision.dto'
import { ResetRoundsDto } from './dto/reset-rounds.dto'
import { RetryTicketDto } from './dto/retry.dto'
import { TicketFilterDto, TicketQueryDto } from './dto/ticket-query.dto'
import { UpdateTicketDto } from './dto/update-ticket.dto'
import { VersionDto } from './dto/version.dto'
import { ResMetricsInterceptor } from './observability/res-metrics.service'
import { RES_TICKET_CONFIG, ResTicketConfig } from './resource-ticket.config'
import { TicketActorService } from './services/ticket-actor.service'
import { SubmitResult, TicketCommandService } from './services/ticket-command.service'
import { ExportLogView, TicketExportService } from './services/ticket-export.service'
import { TicketQueryService } from './services/ticket-query.service'
import { TicketDetailView, TicketView } from './services/ticket-views'
import { WorkerStatusService } from './services/worker-status.service'

/** 每个接口只声明一个权限字符串（上游 @Perm 数组语义为“全部满足”） */
export const permissions = definePermission('res:ticket', {
  LIST: 'list',
  CREATE: 'create',
  UPDATE: 'update',
  READ: 'read',
  APPROVAL: 'approval',
  APPROVE: 'approve',
  RETRY: 'retry',
  TRACK: 'track',
  EXPORT: 'export',
} as const)

function errorBody(key: keyof typeof ErrorEnum): { code: number, message: string } {
  const [code, message] = ErrorEnum[key].split(':')
  return { code: Number(code), message }
}

/** 工单接口限流（KTD14）：取全局阈值与 300 次/分钟中的较大者，避免详情轮询与自动化测试被打断 */
function ticketThrottleLimit(): number {
  return Math.max(300, envNumber('THROTTLE_LIMIT', 20))
}

@ApiTags('Resource - 资源工单')
@ApiSecurityAuth()
@UseInterceptors(ResMetricsInterceptor)
@Throttle({ default: { limit: ticketThrottleLimit, ttl: 60_000 } })
@Controller('res/tickets')
export class TicketController {
  constructor(
    private readonly actors: TicketActorService,
    private readonly queries: TicketQueryService,
    private readonly commands: TicketCommandService,
    private readonly exports: TicketExportService,
    private readonly workerStatus: WorkerStatusService,
    @Inject(RES_TICKET_CONFIG) private readonly config: ResTicketConfig,
  ) {}

  @Get('meta')
  @AllowAnon()
  @ApiOperation({ summary: '页面元数据：提交资格、worker 在线状态、轮次上限、到期提醒天数、枚举标签' })
  async meta(@AuthUser() user: IAuthUser) {
    const actor = await this.actors.resolve(user)
    const submit = evaluateSubmit(actor)
    const scope = resolveScope(actor.roles)
    // 部门选项只对全部范围读取；与执行器状态互不依赖，并行读取
    const [worker, departments] = await Promise.all([
      this.workerStatus.status(),
      scope === DataScope.ALL ? this.queries.listDepartments() : Promise.resolve([]),
    ])
    return {
      canSubmit: submit.ok,
      submitBlockedReason: submit.ok ? null : errorBody(submit.reason),
      scope,
      maxRounds: this.config.maxRounds,
      expiryWarningDays: this.config.expiryWarningDays,
      worker,
      departments,
      labels: {
        ticketStatus: TICKET_STATUS_LABELS,
        executionStatus: EXECUTION_STATUS_LABELS,
        attemptStatus: ATTEMPT_STATUS_LABELS,
        eventType: EVENT_TYPE_LABELS,
        spec: SPEC_LABELS,
        osImage: OS_IMAGE_LABELS,
      },
    }
  }

  @Get('mine')
  @ApiOperation({ summary: '我的申请' })
  @Perm(permissions.LIST)
  async mine(@AuthUser() user: IAuthUser, @Query() dto: TicketQueryDto): Promise<Pagination<TicketView>> {
    return this.queries.listMine(await this.actors.resolve(user), dto)
  }

  @Get('approvals')
  @ApiOperation({ summary: '审批队列：本部门他人提交的待审批工单' })
  @Perm(permissions.APPROVAL)
  async approvals(@AuthUser() user: IAuthUser, @Query() dto: TicketQueryDto): Promise<Pagination<TicketView>> {
    return this.queries.listApprovals(await this.actors.resolve(user), dto)
  }

  @Get()
  @ApiOperation({ summary: '工单追踪：按调用者范围（本人/本部门/全部）' })
  @Perm(permissions.TRACK)
  async track(@AuthUser() user: IAuthUser, @Query() dto: TicketQueryDto): Promise<Pagination<TicketView>> {
    return this.queries.listTrack(await this.actors.resolve(user), dto)
  }

  @Get('export')
  @Bypass()
  @ApiOperation({ summary: '导出 CSV：与追踪列表同范围、同筛选；超过上限返回 2009（JSON）' })
  @Perm(permissions.EXPORT)
  async export(
    @AuthUser() user: IAuthUser,
    @Query() dto: TicketFilterDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<string> {
    const file = await this.exports.export(await this.actors.resolve(user), dto)
    reply.header('Content-Type', 'text/csv; charset=utf-8')
    reply.header('Content-Disposition', `attachment; filename="${file.filename}"`)
    reply.header('X-Content-Type-Options', 'nosniff')
    return file.content
  }

  @Get('export-logs')
  @ApiOperation({ summary: '导出日志（仅全部范围：审计员、管理员）' })
  @Perm(permissions.EXPORT)
  async exportLogs(@AuthUser() user: IAuthUser, @Query() dto: PagerDto): Promise<Pagination<ExportLogView>> {
    return this.exports.listLogs(await this.actors.resolve(user), dto)
  }

  @Get(':id')
  @ApiOperation({ summary: '工单详情：基本信息、审批记录、执行轮次与尝试、事件时间线' })
  @Perm(permissions.READ)
  async detail(@AuthUser() user: IAuthUser, @IdParam() id: number): Promise<TicketDetailView> {
    return this.queries.getDetail(await this.actors.resolve(user), id)
  }

  @Post()
  @ApiOperation({ summary: '提交申请（同一幂等键重复提交返回同一工单）' })
  @Perm(permissions.CREATE)
  async submit(@AuthUser() user: IAuthUser, @Body() dto: CreateTicketDto): Promise<SubmitResult> {
    return this.commands.submit(await this.actors.resolve(user), dto)
  }

  @Put(':id')
  @ApiOperation({ summary: '修改待审批的申请（需携带版本）' })
  @Perm(permissions.UPDATE)
  async edit(@AuthUser() user: IAuthUser, @IdParam() id: number, @Body() dto: UpdateTicketDto): Promise<TicketView> {
    return this.commands.edit(await this.actors.resolve(user), id, dto)
  }

  @Post(':id/withdraw')
  @ApiOperation({ summary: '撤回待审批的申请（需携带版本）' })
  @Perm(permissions.UPDATE)
  async withdraw(@AuthUser() user: IAuthUser, @IdParam() id: number, @Body() dto: VersionDto): Promise<TicketView> {
    return this.commands.withdraw(await this.actors.resolve(user), id, dto)
  }

  @Post(':id/approve')
  @ApiOperation({ summary: '同意（本部门主管，非本人，需携带版本）' })
  @Perm(permissions.APPROVE)
  async approve(@AuthUser() user: IAuthUser, @IdParam() id: number, @Body() dto: ApproveTicketDto): Promise<TicketView> {
    return this.commands.approve(await this.actors.resolve(user), id, dto)
  }

  @Post(':id/reject')
  @ApiOperation({ summary: '驳回（意见必填，需携带版本）' })
  @Perm(permissions.APPROVE)
  async reject(@AuthUser() user: IAuthUser, @IdParam() id: number, @Body() dto: RejectTicketDto): Promise<TicketView> {
    return this.commands.reject(await this.actors.resolve(user), id, dto)
  }

  @Post(':id/retry')
  @ApiOperation({ summary: '手动重试开通失败的工单（携带页面看到的当前轮次）' })
  @Perm(permissions.RETRY)
  async retry(@AuthUser() user: IAuthUser, @IdParam() id: number, @Body() dto: RetryTicketDto): Promise<TicketView> {
    return this.commands.retry(await this.actors.resolve(user), id, dto)
  }

  /** 复用重试的权限码（计划 003 KTD5）：管理员本就绕过权限码，真正只放行管理员的限定在领域层 */
  @Post(':id/reset-rounds')
  @ApiOperation({ summary: '重置轮次（仅管理员；开通失败且轮次已用尽，原因必填，需携带版本；不自动重试）' })
  @Perm(permissions.RETRY)
  async resetRounds(@AuthUser() user: IAuthUser, @IdParam() id: number, @Body() dto: ResetRoundsDto): Promise<TicketView> {
    return this.commands.resetRounds(await this.actors.resolve(user), id, dto)
  }
}
