import { Column, Entity, Index, JoinColumn, ManyToOne, Relation } from 'typeorm'

import { CommonEntity } from '~/common/entity/common.entity'

import { ExecutionStatus, ExecutionTrigger } from '../domain/ticket-status'
import { TicketEntity } from './ticket.entity'

/**
 * 执行轮次：审批通过建第 1 轮，每次手动重试新建一轮。
 * 对应 bull 中的一个 job（jobId = exec-<id>）；租约字段防止同一轮次被并发执行（KTD8）。
 */
@Entity('res_ticket_execution')
@Index('uk_res_ticket_execution_round', ['ticketId', 'roundNo'], { unique: true })
@Index('idx_res_ticket_execution_status_updated', ['status', 'updatedAt'])
export class TicketExecutionEntity extends CommonEntity {
  @Column({ name: 'ticket_id', comment: '工单 id' })
  ticketId: number

  @ManyToOne(() => TicketEntity)
  @JoinColumn({ name: 'ticket_id', foreignKeyConstraintName: 'fk_res_ticket_execution_ticket' })
  ticket: Relation<TicketEntity>

  @Column({ name: 'round_no', comment: '轮次序号，从 1 开始' })
  roundNo: number

  @Column({ length: 16, comment: '触发方式' })
  trigger: ExecutionTrigger

  @Column({ name: 'triggered_by', comment: '触发人用户 id' })
  triggeredBy: number

  @Column({ name: 'triggered_by_name', length: 64, comment: '触发人姓名快照' })
  triggeredByName: string

  @Column({ length: 16, comment: '轮次状态' })
  status: ExecutionStatus

  @Column({ name: 'max_attempts', comment: '本轮自动尝试上限' })
  maxAttempts: number

  @Column({ name: 'failed_attempts', default: 0, comment: '本轮已失败的尝试数（不含中断）' })
  failedAttempts: number

  @Column({ name: 'job_id', type: 'varchar', length: 64, nullable: true, comment: 'bull job id' })
  jobId: string | null

  @Column({ name: 'lease_owner', type: 'varchar', length: 160, nullable: true, comment: '当前执行租约令牌' })
  leaseOwner: string | null

  @Column({ name: 'lease_until', type: 'datetime', precision: 3, nullable: true, comment: '租约到期时间' })
  leaseUntil: Date | null

  @Column({ name: 'next_retry_at', type: 'datetime', precision: 3, nullable: true, comment: '预计下次自动重试时间' })
  nextRetryAt: Date | null

  @Column({ name: 'last_error_code', type: 'varchar', length: 64, nullable: true, comment: '最近一次失败的错误码' })
  lastErrorCode: string | null

  @Column({ name: 'last_error_message', type: 'varchar', length: 500, nullable: true, comment: '最近一次失败的错误信息' })
  lastErrorMessage: string | null

  @Column({ name: 'queued_at', type: 'datetime', precision: 3, comment: '创建（入队）时间' })
  queuedAt: Date

  @Column({ name: 'started_at', type: 'datetime', precision: 3, nullable: true, comment: '首次开始执行时间' })
  startedAt: Date | null

  @Column({ name: 'finished_at', type: 'datetime', precision: 3, nullable: true, comment: '到达终态时间' })
  finishedAt: Date | null

  @Column({ name: 'requeue_count', default: 0, comment: '对账器补投次数' })
  requeueCount: number

  @Column({ name: 'reconcile_failures', default: 0, comment: '对账连续失败次数，达到上限后暂停对账' })
  reconcileFailures: number

  @Column({ name: 'last_reconciled_at', type: 'datetime', precision: 3, nullable: true, comment: '最近一次对账检查时间' })
  lastReconciledAt: Date | null
}
