import { Column, Entity, Index, JoinColumn, ManyToOne, Relation } from 'typeorm'

import { CommonEntity } from '~/common/entity/common.entity'

import { AttemptStatus } from '../domain/ticket-status'
import { TicketExecutionEntity } from './ticket-execution.entity'

/** 执行尝试：worker 每次实际调用开通接口记录一行 */
@Entity('res_ticket_attempt')
@Index('uk_res_ticket_attempt_no', ['executionId', 'attemptNo'], { unique: true })
@Index('idx_res_ticket_attempt_ticket', ['ticketId'])
export class TicketAttemptEntity extends CommonEntity {
  @Column({ name: 'execution_id', comment: '执行轮次 id' })
  executionId: number

  @ManyToOne(() => TicketExecutionEntity)
  @JoinColumn({ name: 'execution_id', foreignKeyConstraintName: 'fk_res_ticket_attempt_execution' })
  execution: Relation<TicketExecutionEntity>

  @Column({ name: 'ticket_id', comment: '工单 id（冗余，便于按工单查询）' })
  ticketId: number

  @Column({ name: 'round_no', comment: '所属轮次序号' })
  roundNo: number

  @Column({ name: 'attempt_no', comment: '本轮内的尝试序号，从 1 开始' })
  attemptNo: number

  @Column({ length: 16, comment: '尝试状态' })
  status: AttemptStatus

  @Column({ name: 'worker_id', length: 128, comment: '执行者标识（主机名:pid:启动随机串）' })
  workerId: string

  @Column({ name: 'job_attempts_made', comment: '开始时 bull job 已失败次数' })
  jobAttemptsMade: number

  @Column({ name: 'started_at', type: 'datetime', precision: 3, comment: '开始时间' })
  startedAt: Date

  @Column({ name: 'finished_at', type: 'datetime', precision: 3, nullable: true, comment: '结束时间' })
  finishedAt: Date | null

  @Column({ name: 'duration_ms', type: 'int', nullable: true, comment: '耗时（毫秒）' })
  durationMs: number | null

  @Column({ name: 'error_code', type: 'varchar', length: 64, nullable: true, comment: '错误码' })
  errorCode: string | null

  @Column({ name: 'error_message', type: 'varchar', length: 500, nullable: true, comment: '错误信息摘要（截断，无堆栈）' })
  errorMessage: string | null

  @Column({ name: 'provider_instance_id', type: 'varchar', length: 64, nullable: true, comment: '开通接口返回的实例 id' })
  providerInstanceId: string | null
}
