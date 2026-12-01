import { ApiProperty } from '@nestjs/swagger'
import { Transform } from 'class-transformer'
import { IsInt, Min } from 'class-validator'

import { toStrictInt } from './transforms'

/** 携带客户端看到的工单版本（KTD4）：撤回等只需版本号的操作直接使用 */
export class VersionDto {
  @ApiProperty({ minimum: 1, description: '页面加载时的工单版本' })
  @Transform(toStrictInt)
  @IsInt({ message: '缺少工单版本，请刷新页面后重试' })
  @Min(1, { message: '工单版本不正确，请刷新页面后重试' })
  version: number
}
