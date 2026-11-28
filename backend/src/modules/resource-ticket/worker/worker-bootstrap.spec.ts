import { EventEmitter } from 'node:events'

import { installProcessHandlers, startWorker } from './worker-bootstrap'

const never = <T>() => new Promise<T>(() => {})

describe('worker 启动与进程级兜底（计划 003 KTD13）', () => {
  let exit: jest.Mock
  let lines: string[]
  const log = (line: string) => {
    lines.push(line)
  }

  beforeEach(() => {
    jest.useFakeTimers()
    exit = jest.fn()
    lines = []
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('创建应用上下文（含首次心跳）一直不完成时，超时后记录日志并以 1 退出', async () => {
    void startWorker({ createContext: () => never<object>(), waitReady: async () => {}, timeoutMs: 60_000, exit, log })
    await jest.advanceTimersByTimeAsync(59_999)
    expect(exit).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)
    expect(exit).toHaveBeenCalledWith(1)
    expect(lines).toEqual(['event=worker.startup_timeout timeoutMs=60000 src=WorkerBootstrap'])
  })

  it('队列一直未就绪时同样在超时后以 1 退出；超时之后才完成的启动结果被忽略', async () => {
    let ready: () => void = () => {}
    const started = startWorker({
      createContext: async () => ({ app: true }),
      waitReady: () => new Promise<void>((resolve) => {
        ready = resolve
      }),
      timeoutMs: 60_000,
      exit,
      log,
    })
    await jest.advanceTimersByTimeAsync(60_000)
    expect(exit).toHaveBeenCalledTimes(1)
    expect(exit).toHaveBeenCalledWith(1)

    ready()
    expect(await started).toBeNull()
    expect(exit).toHaveBeenCalledTimes(1)
  })

  it('正常就绪时返回应用上下文，不退出，计时器已清除', async () => {
    const app = { app: true }
    const started = await startWorker({ createContext: async () => app, waitReady: async () => {}, timeoutMs: 60_000, exit, log })
    expect(started).toBe(app)
    await jest.advanceTimersByTimeAsync(120_000)
    expect(exit).not.toHaveBeenCalled()
    expect(lines).toEqual([])
  })

  it('启动过程抛错时记录错误类别与信息后以 1 退出', async () => {
    const failure = new Error('[resource-ticket] 环境变量 RES_REQUEUE_LIMIT 必须是正整数，当前为 0')
    const createContext = async (): Promise<object> => {
      throw failure
    }
    expect(await startWorker({ createContext, waitReady: async () => {}, timeoutMs: 60_000, exit, log })).toBeNull()
    expect(exit).toHaveBeenCalledWith(1)
    expect(lines).toEqual([expect.stringMatching(/^event=worker\.startup_failed errorClass=Error errorMessage=".*RES_REQUEUE_LIMIT 必须是正整数.*" src=WorkerBootstrap$/)])
  })

  it('未处理的拒绝与未捕获异常都记录结构化日志并以 1 退出', () => {
    const proc = new EventEmitter()
    installProcessHandlers(proc, exit, log)

    proc.emit('unhandledRejection', Object.assign(new Error('connect ECONNRESET'), { code: 'ECONNRESET' }))
    proc.emit('uncaughtException', new TypeError('cannot read properties of undefined'))

    expect(exit.mock.calls).toEqual([[1], [1]])
    expect(lines).toEqual([
      'event=process.unhandled_rejection errorClass=Error:ECONNRESET errorMessage="connect ECONNRESET" src=WorkerBootstrap',
      'event=process.uncaught_exception errorClass=TypeError errorMessage="cannot read properties of undefined" src=WorkerBootstrap',
    ])
  })
})
