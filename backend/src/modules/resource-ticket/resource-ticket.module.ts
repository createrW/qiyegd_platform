import { Inject, Module, OnModuleInit } from '@nestjs/common'
import { TypeOrmModule } from '@nestjs/typeorm'

import { RES_TICKET_ENTITIES } from './entities'
import { ResMetricsInterceptor, ResMetricsService } from './observability/res-metrics.service'
import { OpsSummaryService } from './ops/ops-summary.service'
import { OpsController } from './ops/ops.controller'
import { ProbeModule } from './ops/probe.module'
import { ProvisionQueueModule } from './queue/provision-queue.module'
import { assertTimingInvariants, RES_TICKET_CONFIG, ResTicketConfig } from './resource-ticket.config'
import { TicketActorService } from './services/ticket-actor.service'
import { TicketCommandService } from './services/ticket-command.service'
import { TicketEventService } from './services/ticket-event.service'
import { TicketExportService } from './services/ticket-export.service'
import { TicketQueryService } from './services/ticket-query.service'
import { WorkerStatusService } from './services/worker-status.service'
import { TicketController } from './ticket.controller'

/** API 进程中的资源工单模块：只投递开通任务，不消费（KTD7） */
@Module({
  // ProbeModule 注册 /api/healthz 与 /api/readyz 两条探针（计划 003 KTD12）
  imports: [TypeOrmModule.forFeature(RES_TICKET_ENTITIES), ProvisionQueueModule, ProbeModule],
  controllers: [TicketController, OpsController],
  providers: [
    ResMetricsService,
    ResMetricsInterceptor,
    TicketActorService,
    TicketQueryService,
    TicketCommandService,
    TicketEventService,
    TicketExportService,
    WorkerStatusService,
    OpsSummaryService,
  ],
  exports: [TicketActorService, TicketQueryService, TicketEventService, ResMetricsService],
})
export class ResourceTicketModule implements OnModuleInit {
  constructor(@Inject(RES_TICKET_CONFIG) private readonly config: ResTicketConfig) {}

  onModuleInit(): void {
    assertTimingInvariants(this.config)
  }
}
