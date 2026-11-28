import { Column, Entity, Index } from 'typeorm'

import { CommonEntity } from '~/common/entity/common.entity'

import { TicketStatus } from '../domain/ticket-status'

/**
 * 资源申请工单。数据范围按提交时冻结的部门快照判定（KTD2），
 * 状态迁移只走带 version 的条件更新（KTD4）。
 */
@Entity('res_ticket')
@Index('uk_res_ticket_applicant_request', ['applicantId', 'clientRequestId'], { unique: true })
@Index('idx_res_ticket_dept_status', ['applicantDeptId', 'status'])
@Index('idx_res_ticket_applicant_status', ['applicantId', 'status'])
@Index('idx_res_ticket_status_updated', ['status', 'updatedAt'])
@Index('idx_res_ticket_dept_status_submitted', ['applicantDeptId', 'status', 'submittedAt', 'id'])
@Index('idx_res_ticket_status_expires', ['status', 'expiresAt'])
export class TicketEntity extends CommonEntity {
  @Column({ name: 'applicant_id', comment: '申请人用户 id' })
  applicantId: number

  @Column({ name: 'applicant_name', length: 64, comment: '申请人姓名快照' })
  applicantName: string

  @Column({ name: 'applicant_dept_id', comment: '提交时的部门 id 快照' })
  applicantDeptId: number

  @Column({ name: 'applicant_dept_name', length: 64, comment: '提交时的部门名称快照' })
  applicantDeptName: string

  @Column({ name: 'resource_type', length: 32, comment: '资源类型' })
  resourceType: string

  @Column({ length: 16, comment: '规格' })
  spec: string

  @Column({ name: 'os_image', length: 32, comment: '操作系统镜像' })
  osImage: string

  @Column({ name: 'duration_days', comment: '使用天数（仅记录，不触发回收）' })
  durationDays: number

  @Column({ length: 500, comment: '用途说明' })
  purpose: string

  @Column({ length: 24, comment: '工单状态' })
  status: TicketStatus

  @Column({ default: 1, comment: '乐观并发版本，每次写入递增' })
  version: number

  @Column({ name: 'client_request_id', length: 64, comment: '客户端幂等键' })
  clientRequestId: string

  @Column({ name: 'client_request_hash', length: 64, comment: '规范化提交内容的 SHA-256' })
  clientRequestHash: string

  @Column({ name: 'current_round', default: 0, comment: '当前执行轮次，0 表示尚未审批通过' })
  currentRound: number

  @Column({ name: 'current_execution_id', type: 'int', nullable: true, comment: '当前执行轮次 id' })
  currentExecutionId: number | null

  @Column({ name: 'instance_id', type: 'varchar', length: 64, nullable: true, comment: '开通得到的实例 id' })
  instanceId: string | null

  @Column({ name: 'instance_ip', type: 'varchar', length: 64, nullable: true, comment: '开通得到的内网 IP' })
  instanceIp: string | null

  @Column({ name: 'last_error_code', type: 'varchar', length: 64, nullable: true, comment: '最近一次开通失败的错误码' })
  lastErrorCode: string | null

  @Column({ name: 'last_error_message', type: 'varchar', length: 500, nullable: true, comment: '最近一次开通失败的错误信息' })
  lastErrorMessage: string | null

  @Column({ name: 'submitted_at', type: 'datetime', precision: 3, comment: '提交时间' })
  submittedAt: Date

  @Column({ name: 'decided_at', type: 'datetime', precision: 3, nullable: true, comment: '审批或撤回时间' })
  decidedAt: Date | null

  @Column({ name: 'finished_at', type: 'datetime', precision: 3, nullable: true, comment: '到达开通终态的时间' })
  finishedAt: Date | null

  /** 有效轮次上限 = 配置的 maxRounds + roundCredit；重置轮次与配置类错误调整它，current_round 的语义不变（计划 003 KTD3） */
  @Column({ name: 'round_credit', default: 0, comment: '轮次额度：有效上限等于配置的轮次上限加本列' })
  roundCredit: number

  @Column({ name: 'expires_at', type: 'datetime', precision: 3, nullable: true, comment: '到期时间：开通成功时间加申请天数' })
  expiresAt: Date | null
}
