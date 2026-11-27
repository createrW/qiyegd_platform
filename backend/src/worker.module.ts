import { Module } from '@nestjs/common'
import { ConfigModule } from '@nestjs/config'
import { ScheduleModule } from '@nestjs/schedule'
import { ClsModule } from 'nestjs-cls'

import config from '~/config'
import { DatabaseModule } from '~/shared/database/database.module'
import { LoggerModule } from '~/shared/logger/logger.module'
import { RedisModule } from '~/shared/redis/redis.module'

import { TicketWorkerModule } from './modules/resource-ticket/worker/ticket-worker.module'

/**
 * 独立 worker 进程的根模块（KTD7）：只导入配置、日志、数据库、Redis 与开通模块；
 * 不导入 AppModule / SharedModule / TaskModule，避免定时任务重复执行、系统队列被清空与 Socket 等副作用。
 */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      expandVariables: true,
      // 与 AppModule 相同：第一个文件优先级最高
      envFilePath: ['.env.local', `.env.${process.env.NODE_ENV}`, '.env'],
      load: [...Object.values(config)],
    }),
    // 上游数据库模块的 UniqueConstraint 依赖 ClsService
    ClsModule.forRoot({ global: true }),
    LoggerModule.forRoot(),
    // 对账器的定时扫描；不引入上游 CronService 等定时任务
    ScheduleModule.forRoot(),
    DatabaseModule,
    RedisModule,
    TicketWorkerModule,
  ],
})
export class WorkerModule {}
