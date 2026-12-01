import { ApiProperty, IntersectionType } from '@nestjs/swagger'
import { Transform } from 'class-transformer'
import { IsDateString, IsEnum, IsInt, IsOptional, IsString, MaxLength, Min, Validate } from 'class-validator'

import { PagerDto } from '~/common/dto/pager.dto'

import { TicketStatus } from '../domain/ticket-status'
import { SubmittedRangeConstraint, toStrictInt } from './transforms'

/** 追踪列表与导出共用的筛选条件（U4，同一份定义） */
export class TicketFilterDto {
  @ApiProperty({ enum: TicketStatus, required: false, description: '工单状态' })
  @IsOptional()
  @IsEnum(TicketStatus)
  status?: TicketStatus

  @ApiProperty({ required: false, description: '申请人姓名（模糊匹配）' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  applicant?: string

  @ApiProperty({ required: false, description: '提交时间起（含），YYYY-MM-DD 或 ISO 时间' })
  @IsOptional()
  @IsDateString()
  submittedFrom?: string

  @ApiProperty({ required: false, description: '提交时间止（含），仅日期时包含当天全天' })
  @IsOptional()
  @IsDateString()
  @Validate(SubmittedRangeConstraint)
  submittedTo?: string

  @ApiProperty({ required: false, description: '申请人部门 id（仅全部范围的调用者生效）' })
  @IsOptional()
  @Transform(toStrictInt)
  @IsInt()
  @Min(1)
  deptId?: number
}

export class TicketQueryDto extends IntersectionType(PagerDto, TicketFilterDto) {}
