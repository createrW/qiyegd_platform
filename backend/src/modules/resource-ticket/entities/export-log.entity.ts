import { Column, Entity, Index } from 'typeorm'

import { CommonEntity } from '~/common/entity/common.entity'

/** 导出日志：记录每次 CSV 导出的人员、范围、筛选条件与行数 */
@Entity('res_export_log')
@Index('idx_res_export_log_user', ['userId'])
export class ExportLogEntity extends CommonEntity {
  @Column({ name: 'user_id', comment: '导出人用户 id' })
  userId: number

  @Column({ name: 'user_name', length: 64, comment: '导出人姓名快照' })
  userName: string

  @Column({ length: 8, comment: '导出时的数据范围' })
  scope: string

  @Column({ type: 'json', nullable: true, comment: '筛选条件' })
  filters: Record<string, unknown> | null

  @Column({ name: 'row_count', comment: '导出行数' })
  rowCount: number
}
