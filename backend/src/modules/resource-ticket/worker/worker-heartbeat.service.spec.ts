import { existsSync, promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { Logger } from '@nestjs/common'

import { loadResTicketConfig } from '../resource-ticket.config'
import { WorkerHeartbeatService } from './worker-heartbeat.service'

type ExecResult = [Error | null, unknown][] | null

/** 只实现心跳用到的 MULTI / SET / EXEC / DEL 的 Redis 替身 */
function fakeRedis(exec: () => Promise<ExecResult>) {
  const multi = { set: jest.fn().mockReturnThis(), exec: jest.fn(exec) }
  return { multi: jest.fn(() => multi), del: jest.fn(async () => 1), chain: multi }
}

const OK: ExecResult = [[null, 'OK'], [null, 'OK']]

describe('worker 心跳与心跳文件（计划 003 KTD12）', () => {
  let dir: string
  let file: string
  let lines: string[]
  let service: WorkerHeartbeatService | null

  function create(redis: ReturnType<typeof fakeRedis>, overrides: { heartbeatFile?: string, redisOpTimeoutMs?: number } = {}): WorkerHeartbeatService {
    const config = { ...loadResTicketConfig({}), heartbeatFile: file, redisOpTimeoutMs: 200, ...overrides }
    service = new WorkerHeartbeatService(redis as never, 'test-host:1:abcdef', config)
    return service
  }

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(tmpdir(), 'res-heartbeat-'))
    file = path.join(dir, 'res-worker-heartbeat')
    lines = []
    service = null
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((message: unknown) => {
        lines.push(String(message))
      })
    }
  })

  afterEach(async () => {
    await service?.onApplicationShutdown()
    jest.restoreAllMocks()
    await fs.rm(dir, { recursive: true, force: true })
  })

  const events = () => lines.filter(line => line.startsWith('event=heartbeat.'))

  it('启动时先删除遗留的心跳文件；首次心跳写 Redis 成功后才重新写入文件', async () => {
    await fs.writeFile(file, 'stale')
    const redis = fakeRedis(async () => OK)
    const before = Date.now()
    await create(redis).onApplicationBootstrap()

    const content = await fs.readFile(file, 'utf8')
    expect(content).not.toBe('stale')
    expect(Number(content)).toBeGreaterThanOrEqual(before)
    expect(redis.chain.set).toHaveBeenCalledWith('res:worker:heartbeat:test-host:1:abcdef', content, 'EX', 15)
  })

  it('首次心跳失败时启动抛错，遗留文件已删除且不会重新写入', async () => {
    await fs.writeFile(file, 'stale')
    const redis = fakeRedis(async () => {
      throw new Error('connect ECONNREFUSED redis:6379')
    })
    await expect(create(redis).onApplicationBootstrap()).rejects.toThrow()
    expect(existsSync(file)).toBe(false)
  })

  it('exec 的结果里有命令出错（ioredis 不会因此拒绝）或事务被中止时，心跳失败且不刷新文件', async () => {
    const redis = fakeRedis(async () => [[null, 'OK'], [new Error('WRONGTYPE Operation against a key holding the wrong kind of value'), null]])
    const heartbeat = create(redis)
    await expect(heartbeat.beat()).rejects.toThrow('心跳写入中有命令失败')
    expect(existsSync(file)).toBe(false)

    redis.chain.exec.mockImplementation(async () => null)
    await expect(heartbeat.beat()).rejects.toThrow('心跳事务被中止')
    expect(existsSync(file)).toBe(false)
  })

  it('心跳在 Redis 不答复时于等待上限后失败，期间的定时心跳被跳过、不会并发堆积；之后恢复正常', async () => {
    const redis = fakeRedis(() => new Promise<ExecResult>(() => {}))
    const heartbeat = create(redis, { redisOpTimeoutMs: 100 })

    const first = heartbeat.tick()
    await heartbeat.tick()
    await heartbeat.tick()
    expect(redis.multi).toHaveBeenCalledTimes(1)
    await first
    expect(existsSync(file)).toBe(false)
    expect(events().map(line => line.split(' ')[0])).toEqual(['event=heartbeat.skipped', 'event=heartbeat.skipped', 'event=heartbeat.failed'])
    expect(events()[2]).toContain('errorClass=RedisOpTimeoutError')

    redis.chain.exec.mockImplementation(async () => OK)
    await heartbeat.tick()
    expect(redis.multi).toHaveBeenCalledTimes(2)
    expect(existsSync(file)).toBe(true)
  })

  it('写心跳文件失败只记日志，心跳本身仍算成功', async () => {
    const redis = fakeRedis(async () => OK)
    await expect(create(redis, { heartbeatFile: path.join(dir, '不存在的目录', 'heartbeat') }).beat()).resolves.toBeUndefined()
    expect(events()).toEqual([expect.stringMatching(/^event=heartbeat\.file_failed workerId=test-host:1:abcdef errorClass=Error:ENOENT op=write src=WorkerHeartbeatService$/)])
  })

  it('关闭时删除心跳文件与在线键', async () => {
    const redis = fakeRedis(async () => OK)
    const heartbeat = create(redis)
    await heartbeat.onApplicationBootstrap()
    expect(existsSync(file)).toBe(true)

    await heartbeat.onApplicationShutdown()
    expect(existsSync(file)).toBe(false)
    expect(redis.del).toHaveBeenCalledWith('res:worker:heartbeat:test-host:1:abcdef')
  })
})
