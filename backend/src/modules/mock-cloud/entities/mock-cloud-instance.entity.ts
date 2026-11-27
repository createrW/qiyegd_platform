import { Column, Entity, Index } from 'typeorm'

import { CommonEntity } from '~/common/entity/common.entity'

/** 模拟云厂商侧的实例：以幂等键唯一，只在开通成功时落行（KTD10） */
@Entity('mock_cloud_instance')
@Index('uk_mock_cloud_instance_key', ['idempotencyKey'], { unique: true })
@Index('uk_mock_cloud_instance_id', ['instanceId'], { unique: true })
export class MockCloudInstanceEntity extends CommonEntity {
  @Column({ name: 'idempotency_key', length: 128, comment: '调用方幂等键' })
  idempotencyKey: string

  @Column({ name: 'instance_id', length: 64, comment: '实例 id' })
  instanceId: string

  @Column({ name: 'ticket_id', type: 'int', nullable: true, comment: '调用方工单 id（仅记录）' })
  ticketId: number | null

  @Column({ length: 16, comment: '规格' })
  spec: string

  @Column({ name: 'os_image', length: 32, comment: '镜像' })
  osImage: string

  @Column({ name: 'private_ip', length: 64, comment: '内网 IP' })
  privateIp: string

  @Column({ length: 16, comment: '实例状态' })
  status: string

  @Column({ name: 'request_count', default: 1, comment: '同一幂等键被请求的次数' })
  requestCount: number
}
