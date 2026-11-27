import { Column, Entity, Index, JoinColumn, ManyToOne, Relation } from 'typeorm'

import { CommonEntity } from '~/common/entity/common.entity'

import { ActorType, TicketEventType } from '../domain/ticket-status'
import { TicketEntity } from './ticket.entity'

/** 审计事件：只追加，与业务变更同事务写入；不提供修改或删除接口（KTD12） */
@Entity('res_ticket_event')
@Index('idx_res_ticket_event_ticket', ['ticketId', 'id'])
export class TicketEventEntity extends CommonEntity {
  @Column({ name: 'ticket_id', comment: '工单 id' })
  ticketId: number

  @ManyToOne(() => TicketEntity)
  @JoinColumn({ name: 'ticket_id', foreignKeyConstraintName: 'fk_res_ticket_event_ticket' })
  ticket: Relation<TicketEntity>

  @Column({ name: 'event_type', length: 32, comment: '事件类型' })
  eventType: TicketEventType

  @Column({ name: 'from_status', type: 'varchar', length: 24, nullable: true, comment: '变更前工单状态' })
  fromStatus: string | null

  @Column({ name: 'to_status', type: 'varchar', length: 24, nullable: true, comment: '变更后工单状态' })
  toStatus: string | null

  @Column({ name: 'actor_type', length: 8, comment: '操作者类型' })
  actorType: ActorType

  @Column({ name: 'actor_id', type: 'int', nullable: true, comment: '操作者用户 id' })
  actorId: number | null

  @Column({ name: 'actor_name', type: 'varchar', length: 128, nullable: true, comment: '操作者名称快照' })
  actorName: string | null

  @Column({ name: 'execution_id', type: 'int', nullable: true, comment: '关联执行轮次 id' })
  executionId: number | null

  @Column({ name: 'attempt_id', type: 'int', nullable: true, comment: '关联执行尝试 id' })
  attemptId: number | null

  @Column({ type: 'json', nullable: true, comment: '事件详情' })
  detail: Record<string, unknown> | null
}
