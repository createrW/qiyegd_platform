import { ExportLogEntity } from './export-log.entity'
import { TicketApprovalEntity } from './ticket-approval.entity'
import { TicketAttemptEntity } from './ticket-attempt.entity'
import { TicketEventEntity } from './ticket-event.entity'
import { TicketExecutionEntity } from './ticket-execution.entity'
import { TicketEntity } from './ticket.entity'

/** 资源工单的全部实体：api 模块与 worker 模块共用 */
export const RES_TICKET_ENTITIES = [
  TicketEntity,
  TicketApprovalEntity,
  TicketExecutionEntity,
  TicketAttemptEntity,
  TicketEventEntity,
  ExportLogEntity,
]
