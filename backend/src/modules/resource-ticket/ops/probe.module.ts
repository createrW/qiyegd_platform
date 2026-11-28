import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common'

import { HEALTHZ_PATH, HealthzMiddleware, READYZ_PATH, ReadyzMiddleware } from './probe.middleware'
import { ProbeService } from './probe.service'

/**
 * 存活与就绪探针（计划 003 KTD12）：只为两条 GET 路径注册中间件，由 ResourceTicketModule 导入。
 * 单独成模块，集成测试可以只装配探针与依赖，而不必拉起整个工单模块。
 */
@Module({ providers: [ProbeService] })
export class ProbeModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(HealthzMiddleware).forRoutes({ path: HEALTHZ_PATH, method: RequestMethod.GET })
    consumer.apply(ReadyzMiddleware).forRoutes({ path: READYZ_PATH, method: RequestMethod.GET })
  }
}
