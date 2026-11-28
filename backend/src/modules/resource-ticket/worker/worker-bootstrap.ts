import { errorClassOf, formatResLog } from '../observability/res-log'

/** 启动阶段的日志出口：应用的日志器接管之前（bufferLogs 期间）的日志会被缓存，这里直接写标准错误 */
export type BootstrapLog = (line: string) => void

const SOURCE = 'WorkerBootstrap'

const toStderr: BootstrapLog = line => console.error(line)

export interface WorkerStartup<App> {
  /** 创建应用上下文：会执行各模块的启动钩子，含首次心跳 */
  createContext: () => Promise<App>
  /** 等待开通队列就绪 */
  waitReady: (app: App) => Promise<void>
  timeoutMs: number
  exit: (code: number) => void
  log?: BootstrapLog
}

/**
 * worker 启动（计划 003 KTD13）：从创建应用上下文到队列就绪必须在 timeoutMs 内完成，超时记录日志并以 1 退出；
 * 启动过程抛错同样记录后以 1 退出，交给容器的重启策略拉起。超时后才完成的启动结果被忽略（进程正在退出）。
 */
export async function startWorker<App>(startup: WorkerStartup<App>): Promise<App | null> {
  const log = startup.log ?? toStderr
  let settled = false
  const timer = setTimeout(() => {
    if (settled)
      return
    settled = true
    log(formatResLog('worker.startup_timeout', { timeoutMs: startup.timeoutMs }, SOURCE))
    startup.exit(1)
  }, startup.timeoutMs)
  try {
    const app = await startup.createContext()
    await startup.waitReady(app)
    if (settled)
      return null
    settled = true
    return app
  }
  catch (error) {
    if (!settled) {
      settled = true
      log(formatResLog('worker.startup_failed', { errorClass: errorClassOf(error), errorMessage: (error as Error)?.message }, SOURCE))
      startup.exit(1)
    }
    return null
  }
  finally {
    clearTimeout(timer)
  }
}

interface ProcessEvents {
  on: (event: 'unhandledRejection' | 'uncaughtException', listener: (reason: unknown) => void) => unknown
}

/**
 * 进程级兜底（计划 003 KTD13）：未处理的拒绝与未捕获异常都记录结构化日志后以 1 退出。
 * 与 Node 的默认行为（打印后退出）一致，只是多了一条可按字段检索的日志。
 */
export function installProcessHandlers(proc: ProcessEvents, exit: (code: number) => void, log: BootstrapLog = toStderr): void {
  proc.on('unhandledRejection', (reason) => {
    log(formatResLog('process.unhandled_rejection', { errorClass: errorClassOf(reason), errorMessage: (reason as Error)?.message }, SOURCE))
    exit(1)
  })
  proc.on('uncaughtException', (error) => {
    log(formatResLog('process.uncaught_exception', { errorClass: errorClassOf(error), errorMessage: (error as Error)?.message }, SOURCE))
    exit(1)
  })
}
