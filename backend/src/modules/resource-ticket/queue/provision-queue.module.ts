import { BullModule, BullModuleOptions } from '@nestjs/bull'
import { Module } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'

import { ConfigKeyPaths, IRedisConfig } from '~/config'

import { RES_TICKET_CONFIG, ResTicketConfig, ResTicketConfigModule } from '../resource-ticket.config'
import { PROVISION_QUEUE } from '../resource-ticket.constants'
import { ProvisionQueueService } from './provision-queue.service'

/** 队列参数（KTD6）：lockDuration 15s、stalledInterval 5s、maxStalledCount 2，均可由参数表覆盖 */
export function provisionQueueOptions(redis: IRedisConfig | Record<string, unknown>, cfg: ResTicketConfig): BullModuleOptions {
  return {
    redis,
    prefix: cfg.queuePrefix,
    settings: {
      lockDuration: cfg.queueLockMs,
      stalledInterval: cfg.queueStalledIntervalMs,
      maxStalledCount: cfg.queueMaxStalledCount,
    },
  }
}

/**
 * 开通队列注册：沿用上游 TaskModule 的 registerQueueAsync 写法，Redis 连接取自 `redis` 配置。
 * API 与 worker 都导入本模块；处理器只在 worker 模块中提供（KTD7）。
 */
@Module({
  imports: [
    ResTicketConfigModule,
    BullModule.registerQueueAsync({
      name: PROVISION_QUEUE,
      imports: [ResTicketConfigModule],
      useFactory: (configService: ConfigService<ConfigKeyPaths>, cfg: ResTicketConfig) =>
        provisionQueueOptions(configService.get<IRedisConfig>('redis'), cfg),
      inject: [ConfigService, RES_TICKET_CONFIG],
    }),
  ],
  providers: [ProvisionQueueService],
  exports: [BullModule, ProvisionQueueService, ResTicketConfigModule],
})
export class ProvisionQueueModule {}
