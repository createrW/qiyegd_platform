import { ApiProperty } from '@nestjs/swagger'
import { Transform } from 'class-transformer'
import { IsString, Length } from 'class-validator'

import { trimString } from './transforms'
import { VersionDto } from './version.dto'

/** 管理员重置轮次（计划 003 KTD5）：携带页面看到的版本与必填原因，原因写入审计事件 */
export class ResetRoundsDto extends VersionDto {
  @ApiProperty({ minLength: 2, maxLength: 500, description: '重置原因（必填，去除首尾空白后 2～500 个字符）' })
  @Transform(trimString)
  @IsString({ message: '请填写重置原因' })
  @Length(2, 500, { message: '重置原因需为 2～500 个字符' })
  reason: string
}
