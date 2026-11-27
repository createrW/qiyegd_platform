import { IntersectionType } from '@nestjs/swagger'

import { TicketContentDto } from './create-ticket.dto'
import { VersionDto } from './version.dto'

/** 修改申请：完整内容 + 页面加载时的版本 */
export class UpdateTicketDto extends IntersectionType(TicketContentDto, VersionDto) {}
