/**
 * U8：模拟云接口（真实 Fastify HTTP 服务 + MySQL qiyegd_test）。
 * 测试应用复刻 main.ts 的全局前缀、ValidationPipe、上游响应包装拦截器与异常过滤器，验证 @Bypass 与真实 HTTP 状态。
 */
import { HttpStatus, Logger, ValidationPipe } from '@nestjs/common'
import { ConditionalModule, ConfigModule } from '@nestjs/config'
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core'
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify'
import { Test } from '@nestjs/testing'
import { getRepositoryToken } from '@nestjs/typeorm'
import axios, { AxiosError, AxiosInstance } from 'axios'
import mysql from 'mysql2/promise'

import { AllExceptionsFilter } from '~/common/filters/any-exception.filter'
import { TransformInterceptor } from '~/common/interceptors/transform.interceptor'
import { MockCloudInstanceEntity } from '~/modules/mock-cloud/entities/mock-cloud-instance.entity'
import { MockCloudRequestEntity } from '~/modules/mock-cloud/entities/mock-cloud-request.entity'
import { MOCK_CLOUD_INSTANCES_PATH, MOCK_CLOUD_TOKEN_HEADER, MOCK_MODE_PARAM_KEY } from '~/modules/mock-cloud/mock-cloud.constants'
import { MockCloudModule } from '~/modules/mock-cloud/mock-cloud.module'
import { loadResTicketConfig, RES_TICKET_CONFIG, ResTicketConfig } from '~/modules/resource-ticket/resource-ticket.config'
import { ParamConfigEntity } from '~/modules/system/param-config/param-config.entity'

import { testConfig, testTypeOrmModule } from '../support/test-app'
import { openTestConnection, resetTicketTables } from '../support/test-db'

const TOKEN = 'mock-cloud-integration-token-0123456789abcdef'
const PROVIDER_TIMEOUT_MS = 5000

async function startApp(imports: any[], cfg?: ResTicketConfig): Promise<NestFastifyApplication> {
  let builder = Test.createTestingModule({
    imports: [testTypeOrmModule([ParamConfigEntity]), ...imports],
    providers: [
      { provide: APP_INTERCEPTOR, useClass: TransformInterceptor },
      { provide: APP_FILTER, useClass: AllExceptionsFilter },
    ],
  })
  if (cfg)
    builder = builder.overrideProvider(RES_TICKET_CONFIG).useValue(cfg)
  const moduleRef = await builder.compile()
  const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter())
  app.setGlobalPrefix('api')
  app.useGlobalPipes(new ValidationPipe({
    transform: true,
    whitelist: true,
    transformOptions: { enableImplicitConversion: true },
    errorHttpStatusCode: HttpStatus.UNPROCESSABLE_ENTITY,
    stopAtFirstError: true,
  }))
  await app.listen(0, '127.0.0.1')
  return app
}

async function clientOf(app: NestFastifyApplication): Promise<AxiosInstance> {
  return axios.create({ baseURL: await app.getUrl(), validateStatus: () => true })
}

/** 在给定环境变量下执行，结束后还原 */
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(Object.keys(vars).map(key => [key, process.env[key]]))
  const apply = (values: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined)
        delete process.env[key]
      else
        process.env[key] = value
    }
  }
  apply(vars)
  try {
    return await fn()
  }
  finally {
    apply(saved)
  }
}

function requestBody(key: string) {
  return { idempotencyKey: key, spec: 'small', osImage: 'debian-12', ticketId: 1 }
}

describe('模拟云接口（U8）', () => {
  let app: NestFastifyApplication
  let http: AxiosInstance
  let conn: mysql.Connection

  const post = (key: string, token: string | null = TOKEN, timeout?: number) =>
    http.post(MOCK_CLOUD_INSTANCES_PATH, requestBody(key), { headers: token === null ? {} : { [MOCK_CLOUD_TOKEN_HEADER]: token }, timeout })

  async function setMode(mode: string): Promise<void> {
    await conn.query('UPDATE sys_config SET value = ? WHERE `key` = ?', [mode, MOCK_MODE_PARAM_KEY])
  }

  async function instances(key: string): Promise<mysql.RowDataPacket[]> {
    const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT * FROM mock_cloud_instance WHERE idempotency_key = ?', [key])
    return rows
  }

  async function outcomes(key: string): Promise<string[]> {
    const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT outcome FROM mock_cloud_request WHERE idempotency_key = ? ORDER BY id', [key])
    return rows.map(row => row.outcome)
  }

  beforeAll(async () => {
    conn = await openTestConnection()
    const defaults = testConfig()
    app = await startApp([MockCloudModule], testConfig({ mockCloud: { ...defaults.mockCloud, enabled: true, token: TOKEN } }))
    http = await clientOf(app)
  })

  beforeEach(async () => {
    await resetTicketTables(conn)
    await setMode('success')
  })

  afterAll(async () => {
    await setMode('success')
    await resetTicketTables(conn)
    await app.close()
    await conn.end()
  })

  it('成功模式返回 200 与厂商风格的原始 JSON（不经上游响应包装），同键再次请求返回同一实例', async () => {
    const first = await post('ticket-1')
    expect(first.status).toBe(200)
    expect(first.data).not.toHaveProperty('code')
    expect(first.data).toMatchObject({ idempotencyKey: 'ticket-1', status: 'RUNNING', spec: 'small', osImage: 'debian-12', existing: false })
    expect(first.data.instanceId).toMatch(/^i-[0-9a-f]{16}$/)
    expect(first.data.privateIp).toMatch(/^10\.\d+\.\d+\.\d+$/)

    const second = await post('ticket-1')
    expect(second.status).toBe(200)
    expect(second.data).toMatchObject({ instanceId: first.data.instanceId, existing: true })

    const rows = await instances('ticket-1')
    expect(rows).toHaveLength(1)
    expect(rows[0].request_count).toBe(2)
    expect(await outcomes('ticket-1')).toEqual(['CREATED', 'EXISTING'])
  })

  it('同一个键并发 10 次成功模式请求，只产生 1 个实例行，10 条请求日志', async () => {
    const responses = await Promise.all(Array.from({ length: 10 }, () => post('ticket-2')))

    expect(responses.map(response => response.status)).toEqual(Array.from({ length: 10 }, () => 200))
    expect(new Set(responses.map(response => response.data.instanceId)).size).toBe(1)
    const rows = await instances('ticket-2')
    expect(rows).toHaveLength(1)
    expect(rows[0].request_count).toBe(10)
    const logged = await outcomes('ticket-2')
    expect(logged).toHaveLength(10)
    expect(logged.filter(outcome => outcome === 'CREATED')).toHaveLength(1)
    expect(logged.filter(outcome => outcome === 'EXISTING')).toHaveLength(9)
  })

  it('fail 模式返回 503 与错误码，不产生实例行', async () => {
    await setMode('fail')
    const response = await post('ticket-3')
    expect(response.status).toBe(503)
    expect(response.data).toEqual({ error: { code: 'CAPACITY_UNAVAILABLE', message: expect.stringContaining('fail') } })
    expect(await instances('ticket-3')).toHaveLength(0)
    expect(await outcomes('ticket-3')).toEqual(['FAILED'])
  })

  it('flaky 模式同一个键前 2 次返回 503，第 3 次成功', async () => {
    await setMode('flaky')
    const statuses = []
    for (let attempt = 0; attempt < 3; attempt++)
      statuses.push((await post('ticket-4')).status)
    expect(statuses).toEqual([503, 503, 200])
    expect(await instances('ticket-4')).toHaveLength(1)
    expect(await outcomes('ticket-4')).toEqual(['FAILED', 'FAILED', 'CREATED'])
  })

  it('covers AE10：timeout 模式下客户端在 5 秒放弃，6.5 秒后实例行存在；随后同键请求立即返回同一实例', async () => {
    await setMode('timeout')
    const startedAt = Date.now()
    const error: AxiosError = await post('ticket-5', TOKEN, PROVIDER_TIMEOUT_MS).catch(caught => caught)
    expect(['ECONNABORTED', 'ETIMEDOUT']).toContain(error.code)
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(PROVIDER_TIMEOUT_MS - 50)
    expect(await instances('ticket-5')).toHaveLength(0)

    let rows: mysql.RowDataPacket[] = []
    while (rows.length === 0 && Date.now() - startedAt < 9000) {
      await new Promise(resolve => setTimeout(resolve, 200))
      rows = await instances('ticket-5')
    }
    expect(rows).toHaveLength(1)
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(6400)

    const retryStartedAt = Date.now()
    const retry = await post('ticket-5', TOKEN, PROVIDER_TIMEOUT_MS)
    expect(Date.now() - retryStartedAt).toBeLessThan(1000)
    expect(retry.status).toBe(200)
    expect(retry.data).toMatchObject({ instanceId: rows[0].instance_id, existing: true })
    expect(await outcomes('ticket-5')).toEqual(['TIMEOUT_CREATED', 'EXISTING'])
  }, 30_000)

  it('缺少或错误的令牌返回 HTTP 401，不写实例与请求日志；令牌校验先于参数校验', async () => {
    expect((await post('ticket-6', null)).status).toBe(401)
    expect((await post('ticket-6', 'wrong-token')).status).toBe(401)
    expect((await post('ticket-6', `${TOKEN}x`)).status).toBe(401)
    const invalidBody = await http.post(MOCK_CLOUD_INSTANCES_PATH, { spec: 'small' })
    expect(invalidBody.status).toBe(401)
    expect(await instances('ticket-6')).toHaveLength(0)
    expect(await outcomes('ticket-6')).toEqual([])

    const validTokenInvalidBody = await http.post(MOCK_CLOUD_INSTANCES_PATH, { spec: 'small' }, { headers: { [MOCK_CLOUD_TOKEN_HEADER]: TOKEN } })
    expect(validTokenInvalidBody.status).toBe(422)
  })

  it('模式参数非法时按 success 处理并输出告警日志', async () => {
    await setMode('bogus')
    const warn = jest.spyOn(Logger.prototype, 'warn')
    try {
      const response = await post('ticket-7')
      expect(response.status).toBe(200)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(MOCK_MODE_PARAM_KEY))
      const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT mode, outcome FROM mock_cloud_request WHERE idempotency_key = ?', ['ticket-7'])
      expect(rows).toEqual([{ mode: 'success', outcome: 'CREATED' }])
    }
    finally {
      warn.mockRestore()
    }
  })
})

describe('模拟云模块注册（U8）', () => {
  const conditional = () => [
    ConfigModule.forRoot({ ignoreEnvFile: true, isGlobal: true }),
    ConditionalModule.registerWhen(MockCloudModule, env => loadResTicketConfig(env).mockCloud.enabled),
  ]

  it('MOCK_CLOUD_ENABLED 未开启时该路由不存在（404）', async () => {
    await withEnv({ MOCK_CLOUD_ENABLED: undefined, MOCK_CLOUD_TOKEN: undefined }, async () => {
      const app = await startApp(conditional())
      try {
        const response = await (await clientOf(app)).post(MOCK_CLOUD_INSTANCES_PATH, requestBody('ticket-8'), { headers: { [MOCK_CLOUD_TOKEN_HEADER]: TOKEN } })
        expect(response.status).toBe(404)
      }
      finally {
        await app.close()
      }
    })
  })

  it('开启且令牌合格时路由存在（对照）', async () => {
    await withEnv({ MOCK_CLOUD_ENABLED: 'true', MOCK_CLOUD_TOKEN: TOKEN }, async () => {
      const app = await startApp(conditional())
      try {
        const response = await (await clientOf(app)).post(MOCK_CLOUD_INSTANCES_PATH, requestBody('ticket-9'), { headers: { [MOCK_CLOUD_TOKEN_HEADER]: TOKEN } })
        expect(response.status).toBe(200)
      }
      finally {
        await app.close()
      }
    })
  })

  it.each([
    ['缺失', undefined],
    ['短于 32 位', 'too-short-token'],
  ])('开启但令牌%s时模块初始化失败并给出明确错误', async (_label, token) => {
    await withEnv({ MOCK_CLOUD_ENABLED: 'true', MOCK_CLOUD_TOKEN: token }, async () => {
      // 仓储以替身覆盖，不建立数据库连接，避免初始化失败后后台连接重试
      const compiling = Test.createTestingModule({ imports: [MockCloudModule] })
        .overrideProvider(getRepositoryToken(MockCloudInstanceEntity))
        .useValue({})
        .overrideProvider(getRepositoryToken(MockCloudRequestEntity))
        .useValue({})
        .overrideProvider(getRepositoryToken(ParamConfigEntity))
        .useValue({})
        .compile()
      await expect(compiling).rejects.toThrow(/MOCK_CLOUD_TOKEN 缺失或短于 32 位/)
    })
  })
})
