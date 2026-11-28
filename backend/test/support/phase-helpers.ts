/**
 * 分阶段实验脚本（`recovery-phases.ts`、`redis-fault-phases.ts`、`multi-worker-phases.ts`）共用的样板：
 * 断言、带前缀的日志、等待执行器状态、复位全局状态，以及统一的收尾与退出码。
 * 各脚本只保留自己的场景逻辑。
 */
import { ApiClient, closeApiClients, sleep } from './api-client'
import { openProvisionQueue, setMockMode } from './mock-mode'

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition)
    throw new Error(`断言失败：${message}`)
}

export interface PhaseLogger {
  /** 普通进度行 */
  log: (message: string) => void
  /** 单次观测行：只记录这一次看到的数值，不作吞吐或容量结论 */
  obs: (message: string) => void
}

export function phaseLogger(prefix: string): PhaseLogger {
  return {
    log: message => console.log(`[${prefix}] ${message}`),
    obs: message => console.log(`[${prefix}][obs] ${message}（单次观测）`),
  }
}

/** 每秒轮询一次 /meta，直到执行器状态满足条件或超时；返回最后一次看到的状态，由调用方断言 */
export async function waitForWorker(client: ApiClient, done: (worker: any) => boolean, timeoutMs: number): Promise<any> {
  const startedAt = Date.now()
  let worker: any = null
  while (Date.now() - startedAt < timeoutMs) {
    worker = (await client.get('/res/tickets/meta')).data?.worker
    if (done(worker))
      break
    await sleep(1000)
  }
  return worker
}

/** 恢复开通队列最多等这么久：Redis 不可达时 bull 的命令会一直排队等连接，不会自己失败 */
const QUEUE_RESUME_TIMEOUT_MS = 10_000

async function resumeProvisionQueue(): Promise<void> {
  const queue = openProvisionQueue()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      queue.resume(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`恢复开通队列超过 ${QUEUE_RESUME_TIMEOUT_MS}ms 没有完成（Redis 不可达？）`)), QUEUE_RESUME_TIMEOUT_MS)
      }),
    ])
  }
  catch (error) {
    // 连不上 Redis 时 close 同样会一直等，这里不等它；进程随后由 runPhases 结束
    void queue.close().catch(() => undefined)
    throw error
  }
  finally {
    clearTimeout(timer)
  }
  await queue.close()
}

/**
 * 复位实验留下的全局状态：模拟云模式改回 success，恢复可能被暂停的开通队列（两步都幂等）。
 * 两步互不依赖，一步失败不妨碍另一步执行（比如 api 不可用时队列照样恢复），失败的原因最后一并抛出
 */
export async function resetStack(): Promise<void> {
  const results = await Promise.allSettled([
    ApiClient.login('admin', 'a123456').then(admin => setMockMode(admin, 'success')),
    resumeProvisionQueue(),
  ])
  const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
  if (failures.length > 0)
    throw new Error(failures.map(failure => (failure.reason as Error)?.message ?? String(failure.reason)).join('；'))
}

/** 脚本入口：正常结束以 0 退出；抛错时打印带前缀的错误并以 1 退出。两种情况都先关闭接口客户端 */
export function runPhases(prefix: string, main: () => Promise<void>): void {
  main()
    .then(async () => {
      await closeApiClients()
      process.exit(0)
    })
    .catch(async (error) => {
      console.error(`[${prefix}] ${(error as Error).message}`)
      await closeApiClients()
      process.exit(1)
    })
}
