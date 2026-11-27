import { Injectable } from '@nestjs/common'
import { EntityManager } from 'typeorm'

import { ActorType, TicketEventType } from '../domain/ticket-status'
import { TicketEventEntity } from '../entities/ticket-event.entity'

export interface EventActor {
  type: ActorType
  id?: number | null
  name?: string | null
}

export interface AppendEventInput {
  ticketId: number
  eventType: TicketEventType
  actor: EventActor
  fromStatus?: string | null
  toStatus?: string | null
  executionId?: number | null
  attemptId?: number | null
  detail?: Record<string, unknown> | null
}

/** 错误信息入库前截断，只保留排障摘要（KTD12） */
export const MAX_ERROR_MESSAGE_LENGTH = 500

export function truncateMessage(message: string | null | undefined, max = MAX_ERROR_MESSAGE_LENGTH): string | null {
  if (message === null || message === undefined)
    return null
  const firstLine = String(message).split('\n')[0]
  return firstLine.length > max ? `${firstLine.slice(0, max - 1)}…` : firstLine
}

/**
 * 审计事件只追加（KTD12）。必须传入调用方事务的 EntityManager，
 * 使事件与业务变更同时提交或同时回滚；本服务不提供修改或删除。
 */
@Injectable()
export class TicketEventService {
  async append(manager: EntityManager, input: AppendEventInput): Promise<void> {
    await manager.insert(TicketEventEntity, {
      ticketId: input.ticketId,
      eventType: input.eventType,
      fromStatus: input.fromStatus ?? null,
      toStatus: input.toStatus ?? null,
      actorType: input.actor.type,
      actorId: input.actor.id ?? null,
      actorName: input.actor.name ?? null,
      executionId: input.executionId ?? null,
      attemptId: input.attemptId ?? null,
      detail: input.detail ?? null,
    })
  }
}
