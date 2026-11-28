/**
 * 计划 003 U10：存活与就绪探针（真实 MySQL qiyegd_test 与测试 Redis，经真实 HTTP 服务访问）。
 * 测试应用复刻生产的关键环节：全局前缀 api、全局守卫（这里用计数守卫代替上游鉴权守卫）、限流守卫、
 * 上游的响应包装拦截器；普通路由会经过这些环节，探针由中间件直接答复，不应经过任何一个。
 */
import { CanActivate, Controller, DynamicModule, Get, Module } from '@nestjs/common'
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core'
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify'
import { Test } from '@nestjs/testing'
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler'
import Redis from 'ioredis'

import { REDIS_CLIENT } from '~/common/decorators/inject-redis.decorator'
import { TransformInterceptor } from '~/common/interceptors/transform.interceptor'
import { ProbeModule } from '~/modules/resource-ticket/ops/probe.module'
import { ProbeService } from '~/modules/resource-ticket/ops/probe.service'

import { testTypeOrmModule } from '../support/test-app'
import { testRedisOptions } from '../support/test-redis'

class CountingGuard implements CanActivate {
  calls = 0

  canActivate(): boolean {
    this.calls += 1
    return true
  }
}

@Controller('probe-test')
class GuardedController {
  @Get()
  ping() {
    return { ok: true }
  }
}

@Module({})
class TestRedisModule {
  static with(redis: Redis): DynamicModule {
    return { module: TestRedisModule, global: true, providers: [{ provide: REDIS_CLIENT, useValue: redis }], exports: [REDIS_CLIENT] }
  }
}

/** 一条永远不答复的“数据库”：模拟 MySQL 挂起 */
const hangingDb = { query: () => new Promise(() => {}) }

async function startProbeApp(options: { redis: Redis, guard: CountingGuard, hangingMysql?: boolean }): Promise<NestFastifyApplication> {
  let builder = Test.createTestingModule({
    imports: [testTypeOrmModule(), TestRedisModule.with(options.redis), ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1 }]), ProbeModule],
    controllers: [GuardedController],
    providers: [
      { provide: APP_GUARD, useValue: options.guard },
      { provide: APP_GUARD, useClass: ThrottlerGuard },
      { provide: APP_INTERCEPTOR, useClass: TransformInterceptor },
    ],
  })
  if (options.hangingMysql)
    builder = builder.overrideProvider(ProbeService).useFactory({ factory: (redis: Redis) => new ProbeService(hangingDb as never, redis), inject: [REDIS_CLIENT] })
  const moduleRef = await builder.compile()
  const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter())
  app.setGlobalPrefix('api')
  await app.listen(0, '127.0.0.1')
  return app
}

async function get(app: NestFastifyApplication, path: string): Promise<{ status: number, text: string, body: any, elapsedMs: number }> {
  const startedAt = Date.now()
  const response = await fetch(`${await app.getUrl()}${path}`)
  const text = await response.text()
  return { status: response.status, text, body: JSON.parse(text), elapsedMs: Date.now() - startedAt }
}

describe('存活与就绪探针（计划 003 U10）', () => {
  const opened: { app?: NestFastifyApplication, redis?: Redis }[] = []

  afterEach(async () => {
    for (const { app, redis } of opened.splice(0)) {
      await app?.close()
      redis?.disconnect()
    }
  })

  it('covers AE9：两个探针匿名可访问，响应只有状态与依赖 up/down；不经过全局守卫、响应包装拦截器，也不计入限流', async () => {
    const guard = new CountingGuard()
    const redis = new Redis(testRedisOptions())
    const app = await startProbeApp({ redis, guard })
    opened.push({ app, redis })

    // 对照：普通路由经过守卫与包装拦截器，并受限流（每分钟 1 次）约束
    const normal = await get(app, '/api/probe-test')
    expect(normal.status).toBe(200)
    expect(normal.body).toMatchObject({ code: 200, data: { ok: true } })
    expect((await get(app, '/api/probe-test')).status).toBe(429)
    expect(guard.calls).toBeGreaterThanOrEqual(1)

    guard.calls = 0
    for (let i = 0; i < 5; i++) {
      const live = await get(app, '/api/healthz')
      expect(live).toMatchObject({ status: 200, body: { status: 'ok' } })
      const ready = await get(app, '/api/readyz')
      expect(ready.status).toBe(200)
      expect(ready.body).toEqual({ status: 'ok', checks: { mysql: 'up', redis: 'up' } })
    }
    expect(guard.calls).toBe(0)
  })

  it('covers AE9：Redis 不可用时 /api/readyz 在 3 秒内返回 503、checks.redis=down，响应不含连接地址与错误原文；/api/healthz 仍为 200', async () => {
    const guard = new CountingGuard()
    // 指向一个没有服务的端口：连接被拒绝，命令要么立即失败，要么排队到等待上限
    const redis = new Redis({ host: '127.0.0.1', port: 1, lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => 200 })
    redis.on('error', () => {})
    const app = await startProbeApp({ redis, guard })
    opened.push({ app, redis })

    const ready = await get(app, '/api/readyz')
    expect(ready.status).toBe(503)
    expect(ready.body).toEqual({ status: 'unavailable', checks: { mysql: 'up', redis: 'down' } })
    expect(ready.elapsedMs).toBeLessThan(3000)
    expect(ready.text).not.toContain('127.0.0.1')
    expect(ready.text).not.toContain('ECONNREFUSED')

    expect(await get(app, '/api/healthz')).toMatchObject({ status: 200, body: { status: 'ok' } })
    expect(guard.calls).toBe(0)
  })

  it('数据库不答复时 /api/readyz 在 3 秒内返回 503、checks.mysql=down，Redis 结果不受影响', async () => {
    const guard = new CountingGuard()
    const redis = new Redis(testRedisOptions())
    const app = await startProbeApp({ redis, guard, hangingMysql: true })
    opened.push({ app, redis })

    const ready = await get(app, '/api/readyz')
    expect(ready.status).toBe(503)
    expect(ready.body).toEqual({ status: 'unavailable', checks: { mysql: 'down', redis: 'up' } })
    expect(ready.elapsedMs).toBeGreaterThanOrEqual(1900)
    expect(ready.elapsedMs).toBeLessThan(3000)
  })
})
