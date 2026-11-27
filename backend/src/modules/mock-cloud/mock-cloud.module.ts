import { Module } from '@nestjs/common'
import { TypeOrmModule } from '@nestjs/typeorm'

import { RES_TICKET_CONFIG, ResTicketConfigModule } from '~/modules/resource-ticket/resource-ticket.config'
import { ParamConfigModule } from '~/modules/system/param-config/param-config.module'

import { MockCloudInstanceEntity } from './entities/mock-cloud-instance.entity'
import { MockCloudRequestEntity } from './entities/mock-cloud-request.entity'
import { MockCloudTokenGuard } from './mock-cloud-token.guard'
import { MOCK_CLOUD_SETTINGS } from './mock-cloud.constants'
import { MockCloudController } from './mock-cloud.controller'
import { MockCloudService } from './mock-cloud.service'
import { mockCloudSettingsFactory } from './mock-cloud.settings'

/** 模拟云模块：运行在 api 进程，由 AppModule 按 MOCK_CLOUD_ENABLED 条件注册；模式参数复用上游参数配置 */
@Module({
  imports: [
    ResTicketConfigModule,
    ParamConfigModule,
    TypeOrmModule.forFeature([MockCloudInstanceEntity, MockCloudRequestEntity]),
  ],
  controllers: [MockCloudController],
  providers: [
    { provide: MOCK_CLOUD_SETTINGS, useFactory: mockCloudSettingsFactory, inject: [RES_TICKET_CONFIG] },
    MockCloudService,
    MockCloudTokenGuard,
  ],
})
export class MockCloudModule {}
