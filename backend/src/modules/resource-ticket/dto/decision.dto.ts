import { ApiProperty } from '@nestjs/swagger'
import { Transform } from 'class-transformer'
import { IsOptional, IsString, Length, MaxLength } from 'class-validator'

import { trimString } from './transforms'
import { VersionDto } from './version.dto'

export class ApproveTicketDto extends VersionDto {
  @ApiProperty({ required: false, maxLength: 500, description: '审批意见（可选）' })
  @IsOptional()
  @Transform(trimString)
  @IsString({ message: '审批意见必须是文本' })
  @MaxLength(500, { message: '审批意见最多 500 个字符' })
  comment?: string
}

export class RejectTicketDto extends VersionDto {
  @ApiProperty({ minLength: 2, maxLength: 500, description: '驳回意见（必填）' })
  @Transform(trimString)
  @IsString({ message: '请填写驳回意见' })
  @Length(2, 500, { message: '驳回意见需为 2～500 个字符' })
  comment: string
}
