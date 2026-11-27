/**
 * 测试用 HTTP 应用：复刻 main.ts 的全局前缀、ValidationPipe、上游响应包装拦截器与异常过滤器，
 * 用于在测试进程内提供真实的模拟云接口（U8 / U9 / U10 的集成测试共用）。
 */
import { HttpStatus, ValidationPipe } from '@nestjs/common'
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core'
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify'
import { Test } from '@nestjs/testing'
import mysql from 'mysql2/promise'

import { AllExceptionsFilter } from '~/common/filters/any-exception.filter'
import { TransformInterceptor } from '~/common/interceptors/transform.interceptor'
import { MOCK_MODE_PARAM_KEY } from '~/modules/mock-cloud/mock-cloud.constants'
import { MockCloudModule } from '~/modules/mock-cloud/mock-cloud.module'
import { RES_TICKET_CONFIG, ResTicketConfig } from '~/modules/resource-ticket/resource-ticket.config'
import { ParamConfigEntity } from '~/modules/system/param-config/param-config.entity'

import { testConfig, testTypeOrmModule } from './test-app'

export const MOCK_TOKEN = 'mock-cloud-integration-token-0123456789abcdef'

export async function startHttpApp(imports: any[], cfg?: ResTicketConfig): Promise<NestFastifyApplication> {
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

/** 启动启用了模拟云接口（令牌为 MOCK_TOKEN）的测试服务 */
export async function startMockCloud(): Promise<NestFastifyApplication> {
  const defaults = testConfig()
  return startHttpApp([MockCloudModule], testConfig({ mockCloud: { ...defaults.mockCloud, enabled: true, token: MOCK_TOKEN } }))
}

/** 切换模拟云模式（写上游参数配置表） */
export async function setMockMode(conn: mysql.Connection, mode: string): Promise<void> {
  await conn.query('UPDATE sys_config SET value = ? WHERE `key` = ?', [mode, MOCK_MODE_PARAM_KEY])
}

/** 某个幂等键在模拟云侧的请求结果序列 */
export async function mockOutcomes(conn: mysql.Connection, idempotencyKey: string): Promise<string[]> {
  const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT outcome FROM mock_cloud_request WHERE idempotency_key = ? ORDER BY id', [idempotencyKey])
  return rows.map(row => row.outcome)
}
