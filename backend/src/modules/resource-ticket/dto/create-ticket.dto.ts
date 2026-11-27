import { ApiProperty } from '@nestjs/swagger'
import { Transform, Type } from 'class-transformer'
import { IsEnum, IsInt, IsString, IsUUID, Length, Max, Min } from 'class-validator'

import { InstanceSpec, OsImage } from '../domain/ticket-status'

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value)

/** 申请内容（白名单）。状态、部门、申请人等受保护字段不在 DTO 中，由服务端决定 */
export class TicketContentDto {
  @ApiProperty({ enum: InstanceSpec, description: '规格' })
  @IsEnum(InstanceSpec, { message: '规格不在可选范围内' })
  spec: InstanceSpec

  @ApiProperty({ enum: OsImage, description: '操作系统镜像' })
  @IsEnum(OsImage, { message: '操作系统镜像不在可选范围内' })
  osImage: OsImage

  @ApiProperty({ minimum: 1, maximum: 90, description: '使用天数（仅记录）' })
  @Type(() => Number)
  @IsInt({ message: '使用天数必须是整数' })
  @Min(1, { message: '使用天数需在 1～90 天之间' })
  @Max(90, { message: '使用天数需在 1～90 天之间' })
  durationDays: number

  @ApiProperty({ minLength: 5, maxLength: 500, description: '用途说明' })
  @Transform(trim)
  @IsString({ message: '请填写用途说明' })
  @Length(5, 500, { message: '用途说明需为 5～500 个字符' })
  purpose: string
}

export class CreateTicketDto extends TicketContentDto {
  @ApiProperty({ description: '客户端幂等键：打开表单时生成的 UUID，失败重试保留、成功后更换' })
  @IsUUID(undefined, { message: '提交编号格式不正确，请刷新页面后重试' })
  clientRequestId: string
}
