import { Body, Controller, HttpCode, Post, Res, UseGuards } from '@nestjs/common'
import { ApiOperation, ApiTags } from '@nestjs/swagger'
import { SkipThrottle } from '@nestjs/throttler'
import { FastifyReply } from 'fastify'

import { Bypass } from '~/common/decorators/bypass.decorator'
import { Public } from '~/modules/auth/decorators/public.decorator'

import { CreateInstanceDto } from './dto/create-instance.dto'
import { MockCloudTokenGuard } from './mock-cloud-token.guard'
import { MockErrorBody, MockInstanceBody } from './mock-cloud.constants'
import { MockCloudService } from './mock-cloud.service'

/**
 * 模拟云厂商接口（仅隔离环境，MOCK_CLOUD_ENABLED=true 时注册）。
 * 跳过 JWT 与限流，改用内部令牌头；以厂商风格的原始 JSON 与真实 HTTP 状态返回。
 */
@ApiTags('Mock - 模拟云（仅隔离环境）')
@Public()
@SkipThrottle()
@UseGuards(MockCloudTokenGuard)
@Controller('mock-cloud/v1')
export class MockCloudController {
  constructor(private readonly service: MockCloudService) {}

  @Post('instances')
  @Bypass()
  @HttpCode(200)
  @ApiOperation({ summary: '开通实例：同一幂等键只创建一次；按参数 res_mock_cloud_mode 模拟成功/失败/超时/抖动' })
  async createInstance(
    @Body() dto: CreateInstanceDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<MockInstanceBody | MockErrorBody> {
    const result = await this.service.createInstance(dto)
    reply.status(result.httpStatus)
    return result.body
  }
}
