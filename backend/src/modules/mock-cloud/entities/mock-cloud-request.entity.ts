import { Column, Entity, Index } from 'typeorm'

import { CommonEntity } from '~/common/entity/common.entity'

/** 模拟云接口的请求日志：用于断言调用次数与每次的结果 */
@Entity('mock_cloud_request')
@Index('idx_mock_cloud_request_key', ['idempotencyKey'])
export class MockCloudRequestEntity extends CommonEntity {
  @Column({ name: 'idempotency_key', length: 128, comment: '调用方幂等键' })
  idempotencyKey: string

  @Column({ length: 16, comment: '处理该请求时的模拟模式' })
  mode: string

  @Column({ length: 24, comment: '结果：CREATED / EXISTING / FAILED / TIMEOUT_CREATED' })
  outcome: string

  @Column({ name: 'http_status', comment: '返回的 HTTP 状态' })
  httpStatus: number

  @Column({ name: 'latency_ms', comment: '处理耗时（毫秒）' })
  latencyMs: number
}
