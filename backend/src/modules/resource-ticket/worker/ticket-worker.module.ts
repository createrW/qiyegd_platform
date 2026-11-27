import { randomBytes } from 'node:crypto'
import { hostname } from 'node:os'

import { Inject, Module, OnModuleInit } from '@nestjs/common'
import { TypeOrmModule } from '@nestjs/typeorm'

import { RES_TICKET_ENTITIES } from '../entities'
import { ProvisionQueueModule } from '../queue/provision-queue.module'
import { assertMockCloudConfig, assertTimingInvariants, RES_TICKET_CONFIG, ResTicketConfig } from '../resource-ticket.config'
import { WORKER_ID } from '../resource-ticket.constants'
import { TicketEventService } from '../services/ticket-event.service'
import { CloudProvider, CloudProviderClient } from './cloud-provider.client'
import { ProvisionExecutorService } from './provision-executor.service'
import { ProvisionReconcilerService } from './provision-reconciler.service'
import { ProvisionProcessor } from './provision.processor'
import { WorkerHeartbeatService } from './worker-heartbeat.service'

/** worker 标识：主机名:pid:启动随机串 */
export function createWorkerId(): string {
  return `${hostname()}:${process.pid}:${randomBytes(3).toString('hex')}`
}

/** worker 进程中的开通模块：消费开通队列、执行开通、对账补投、写心跳（KTD7/KTD8/KTD9）；需根模块提供 ScheduleModule */
@Module({
  imports: [TypeOrmModule.forFeature(RES_TICKET_ENTITIES), ProvisionQueueModule],
  providers: [
    { provide: WORKER_ID, useFactory: createWorkerId },
    { provide: CloudProvider, useClass: CloudProviderClient },
    TicketEventService,
    ProvisionExecutorService,
    ProvisionProcessor,
    ProvisionReconcilerService,
    WorkerHeartbeatService,
  ],
  exports: [WORKER_ID, ProvisionExecutorService],
})
export class TicketWorkerModule implements OnModuleInit {
  constructor(@Inject(RES_TICKET_CONFIG) private readonly config: ResTicketConfig) {}

  onModuleInit(): void {
    assertTimingInvariants(this.config)
    // 模拟云只在 api 进程注册，worker 只调用它；同样断言，使生产环境误开时两个进程都拒绝启动（计划 002 KTD1）
    assertMockCloudConfig(this.config)
  }
}
