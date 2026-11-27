import { Inject, Module, OnModuleInit } from '@nestjs/common'
import { TypeOrmModule } from '@nestjs/typeorm'

import { ExportLogEntity } from './entities/export-log.entity'
import { TicketApprovalEntity } from './entities/ticket-approval.entity'
import { TicketAttemptEntity } from './entities/ticket-attempt.entity'
import { TicketEventEntity } from './entities/ticket-event.entity'
import { TicketExecutionEntity } from './entities/ticket-execution.entity'
import { TicketEntity } from './entities/ticket.entity'
import { ProvisionQueueModule } from './queue/provision-queue.module'
import { assertTimingInvariants, RES_TICKET_CONFIG, ResTicketConfig } from './resource-ticket.config'
import { TicketActorService } from './services/ticket-actor.service'
import { TicketCommandService } from './services/ticket-command.service'
import { TicketEventService } from './services/ticket-event.service'
import { TicketExportService } from './services/ticket-export.service'
import { TicketQueryService } from './services/ticket-query.service'
import { WorkerStatusService } from './services/worker-status.service'
import { TicketController } from './ticket.controller'

export const RES_TICKET_ENTITIES = [
  TicketEntity,
  TicketApprovalEntity,
  TicketExecutionEntity,
  TicketAttemptEntity,
  TicketEventEntity,
  ExportLogEntity,
]

/** API 进程中的资源工单模块：只投递开通任务，不消费（KTD7） */
@Module({
  imports: [TypeOrmModule.forFeature(RES_TICKET_ENTITIES), ProvisionQueueModule],
  controllers: [TicketController],
  providers: [
    TicketActorService,
    TicketQueryService,
    TicketCommandService,
    TicketEventService,
    TicketExportService,
    WorkerStatusService,
  ],
  exports: [TicketActorService, TicketQueryService, TicketEventService],
})
export class ResourceTicketModule implements OnModuleInit {
  constructor(@Inject(RES_TICKET_CONFIG) private readonly config: ResTicketConfig) {}

  onModuleInit(): void {
    assertTimingInvariants(this.config)
  }
}
