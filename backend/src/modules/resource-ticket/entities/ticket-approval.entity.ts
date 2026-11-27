import { Column, Entity, Index, JoinColumn, ManyToOne, Relation } from 'typeorm'

import { CommonEntity } from '~/common/entity/common.entity'

import { ApprovalDecision } from '../domain/ticket-status'
import { TicketEntity } from './ticket.entity'

/** 审批记录：一级审批，一张工单至多一条（唯一约束是并发审批的第二道防线） */
@Entity('res_ticket_approval')
@Index('uk_res_ticket_approval_ticket', ['ticketId'], { unique: true })
export class TicketApprovalEntity extends CommonEntity {
  @Column({ name: 'ticket_id', comment: '工单 id' })
  ticketId: number

  @ManyToOne(() => TicketEntity)
  @JoinColumn({ name: 'ticket_id', foreignKeyConstraintName: 'fk_res_ticket_approval_ticket' })
  ticket: Relation<TicketEntity>

  @Column({ name: 'approver_id', comment: '审批人用户 id' })
  approverId: number

  @Column({ name: 'approver_name', length: 64, comment: '审批人姓名快照' })
  approverName: string

  @Column({ name: 'approver_dept_id', comment: '审批人部门 id 快照' })
  approverDeptId: number

  @Column({ length: 16, comment: '审批结论' })
  decision: ApprovalDecision

  @Column({ type: 'varchar', length: 500, nullable: true, comment: '审批意见' })
  comment: string | null

  @Column({ name: 'ticket_version', comment: '审批时看到的工单版本' })
  ticketVersion: number
}
