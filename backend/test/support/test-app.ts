/**
 * 集成测试用的 Nest 测试模块：真实 TypeORM 连接到 qiyegd_test，注入被测服务与可覆盖的配置。
 */
import { Provider } from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import { TypeOrmModule } from '@nestjs/typeorm'

import { MockCloudInstanceEntity } from '~/modules/mock-cloud/entities/mock-cloud-instance.entity'
import { MockCloudRequestEntity } from '~/modules/mock-cloud/entities/mock-cloud-request.entity'
import { ExportLogEntity } from '~/modules/resource-ticket/entities/export-log.entity'
import { TicketApprovalEntity } from '~/modules/resource-ticket/entities/ticket-approval.entity'
import { TicketAttemptEntity } from '~/modules/resource-ticket/entities/ticket-attempt.entity'
import { TicketEventEntity } from '~/modules/resource-ticket/entities/ticket-event.entity'
import { TicketExecutionEntity } from '~/modules/resource-ticket/entities/ticket-execution.entity'
import { TicketEntity } from '~/modules/resource-ticket/entities/ticket.entity'
import { loadResTicketConfig, RES_TICKET_CONFIG, ResTicketConfig } from '~/modules/resource-ticket/resource-ticket.config'

import { TEST_DB } from './test-db'

export const RES_ENTITIES = [
  TicketEntity,
  TicketApprovalEntity,
  TicketExecutionEntity,
  TicketAttemptEntity,
  TicketEventEntity,
  ExportLogEntity,
  MockCloudInstanceEntity,
  MockCloudRequestEntity,
]

export function testConfig(overrides: Partial<ResTicketConfig> = {}): ResTicketConfig {
  return { ...loadResTicketConfig({}), ...overrides }
}

export async function createTicketTestingModule(
  providers: Provider[],
  options: { config?: Partial<ResTicketConfig>, imports?: any[] } = {},
): Promise<TestingModule> {
  return Test.createTestingModule({
    imports: [
      TypeOrmModule.forRoot({
        type: 'mysql',
        host: process.env.QY_DB_HOST || 'mysql',
        port: Number(process.env.QY_DB_PORT || 3306),
        username: 'root',
        password: process.env.QY_DB_PASSWORD,
        database: TEST_DB,
        entities: RES_ENTITIES,
        synchronize: false,
        logging: false,
      }),
      TypeOrmModule.forFeature(RES_ENTITIES),
      ...(options.imports ?? []),
    ],
    providers: [{ provide: RES_TICKET_CONFIG, useValue: testConfig(options.config) }, ...providers],
  }).compile()
}
