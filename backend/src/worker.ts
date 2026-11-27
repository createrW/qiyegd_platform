import { getQueueToken } from '@nestjs/bull'
import { Logger } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { Queue } from 'bull'

import { PROVISION_QUEUE, WORKER_ID } from './modules/resource-ticket/resource-ticket.constants'
import { LoggerService } from './shared/logger/logger.service'
import { WorkerModule } from './worker.module'

/** 开通 worker 入口：无 HTTP 服务，只消费 res-provision 队列（KTD7） */
async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule, { bufferLogs: true })
  app.useLogger(app.get(LoggerService))
  // 收到 SIGTERM 时关闭队列（等待进行中的 job 结束）并删除在线心跳键
  app.enableShutdownHooks()

  const logger = new Logger('Worker')
  const queue = app.get<Queue>(getQueueToken(PROVISION_QUEUE))
  await queue.isReady()
  logger.log(`开通队列已连接：${queue.name}，worker=${app.get<string>(WORKER_ID)}`)
}

bootstrap().catch((error) => {
  // 参数不变量或模拟云令牌校验失败等启动错误：输出原因后以非零码退出
  console.error('[worker] 启动失败：', error)
  process.exit(1)
})
