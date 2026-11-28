import { getQueueToken } from '@nestjs/bull'
import { INestApplicationContext, Logger } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { Queue } from 'bull'

import { loadResTicketConfig } from './modules/resource-ticket/resource-ticket.config'
import { PROVISION_QUEUE, WORKER_ID } from './modules/resource-ticket/resource-ticket.constants'
import { installProcessHandlers, startWorker } from './modules/resource-ticket/worker/worker-bootstrap'
import { LoggerService } from './shared/logger/logger.service'
import { WorkerModule } from './worker.module'

/** 启动超时取配置；环境变量非法时这里先用缺省值，模块初始化时同一份配置会再次校验并给出明确错误 */
function startupTimeoutMs(): number {
  try {
    return loadResTicketConfig(process.env).workerStartupTimeoutMs
  }
  catch {
    return 60_000
  }
}

async function createWorkerContext(): Promise<INestApplicationContext> {
  const app = await NestFactory.createApplicationContext(WorkerModule, { bufferLogs: true })
  app.useLogger(app.get(LoggerService))
  // 收到 SIGTERM 时：对账器等进行中的扫描结束，队列关闭（等待进行中的 job），删除在线心跳键与心跳文件
  app.enableShutdownHooks()
  return app
}

/** 开通 worker 入口：无 HTTP 服务，只消费 res-provision 队列（KTD7）；启动与进程级异常的兜底见 worker-bootstrap（计划 003 KTD13） */
installProcessHandlers(process, code => process.exit(code))
void startWorker({
  createContext: createWorkerContext,
  waitReady: async (app) => {
    const queue = app.get<Queue>(getQueueToken(PROVISION_QUEUE))
    await queue.isReady()
    new Logger('Worker').log(`开通队列已连接：${queue.name}，worker=${app.get<string>(WORKER_ID)}`)
  },
  timeoutMs: startupTimeoutMs(),
  exit: code => process.exit(code),
})
