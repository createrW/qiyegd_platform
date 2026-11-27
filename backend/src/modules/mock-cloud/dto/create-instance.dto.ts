import { ApiProperty } from '@nestjs/swagger'
import { Type } from 'class-transformer'
import { IsInt, IsOptional, IsString, Length, Min } from 'class-validator'

/** 模拟云厂商的开通请求：只做长度校验，不依赖工单领域枚举 */
export class CreateInstanceDto {
  @ApiProperty({ description: '调用方幂等键：同一个键只会创建一个实例' })
  @IsString()
  @Length(1, 128)
  idempotencyKey: string

  @ApiProperty({ description: '规格' })
  @IsString()
  @Length(1, 16)
  spec: string

  @ApiProperty({ description: '镜像' })
  @IsString()
  @Length(1, 32)
  osImage: string

  @ApiProperty({ required: false, description: '调用方工单 id（仅记录）' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  ticketId?: number
}
