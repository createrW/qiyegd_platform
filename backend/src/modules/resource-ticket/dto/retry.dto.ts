import { ApiProperty } from '@nestjs/swagger'
import { Type } from 'class-transformer'
import { IsInt, Min } from 'class-validator'

/** 手动重试：携带页面看到的当前轮次，作为并发重试的互斥条件（R13） */
export class RetryTicketDto {
  @ApiProperty({ minimum: 1, description: '页面看到的当前轮次' })
  @Type(() => Number)
  @IsInt({ message: '缺少当前轮次，请刷新页面后重试' })
  @Min(1, { message: '当前轮次不正确，请刷新页面后重试' })
  expectedRound: number
}
