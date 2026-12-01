import { Controller, Get, Optional, UseInterceptors } from '@nestjs/common'
import { ApiOperation, ApiTags } from '@nestjs/swagger'

import { ApiSecurityAuth } from '~/common/decorators/swagger.decorator'
import { AuthUser } from '~/modules/auth/decorators/auth-user.decorator'
import { Perm } from '~/modules/auth/decorators/permission.decorator'

import { OpsMetrics, ResMetricsInterceptor, ResMetricsService } from '../observability/res-metrics.service'
import { TicketActorService } from '../services/ticket-actor.service'
import { permissions } from '../ticket.controller'
import { OpsSummary, OpsSummaryService } from './ops-summary.service'

/**
 * 运维概览（计划 003 KTD11）：复用追踪的权限码 res:ticket:track（员工没有，被权限码拦截），
 * 服务层只放行数据范围为全部的角色（管理员、审计员），主管返回 2004。
 */
@ApiTags('Resource - 运维概览')
@ApiSecurityAuth()
@UseInterceptors(ResMetricsInterceptor)
@Controller('res/ops')
export class OpsController {
  constructor(
    private readonly actors: TicketActorService,
    private readonly summaries: OpsSummaryService,
    @Optional() private readonly resMetrics?: ResMetricsService,
  ) {}

  @Get('summary')
  @ApiOperation({ summary: '运维概览：工单与执行轮次的计数和时长、被暂停对账的轮次、到期统计、worker 快照（仅管理员与审计员）' })
  @Perm(permissions.TRACK)
  async summary(@AuthUser() user: IAuthUser): Promise<OpsSummary> {
    return this.summaries.summary(await this.actors.resolve(user))
  }

  @Get('metrics')
  @ApiOperation({ summary: '低基数运维指标：API 运行指标、工单分布与 worker 快照（仅管理员与审计员）' })
  @Perm(permissions.TRACK)
  async metrics(@AuthUser() user: IAuthUser): Promise<OpsMetrics> {
    const summary = await this.summaries.summary(await this.actors.resolve(user))
    return (this.resMetrics ?? new ResMetricsService()).toOpsMetrics(summary)
  }
}
