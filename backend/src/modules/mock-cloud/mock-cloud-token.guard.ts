import { CanActivate, ExecutionContext, Inject, Injectable, UnauthorizedException } from '@nestjs/common'
import { FastifyRequest } from 'fastify'

import { MOCK_CLOUD_SETTINGS, MOCK_CLOUD_TOKEN_HEADER } from './mock-cloud.constants'
import { MockCloudSettings, tokenMatches } from './mock-cloud.settings'

/** 内部令牌校验：守卫先于参数校验执行，无令牌或令牌错误一律 HTTP 401，不触达服务 */
@Injectable()
export class MockCloudTokenGuard implements CanActivate {
  constructor(@Inject(MOCK_CLOUD_SETTINGS) private readonly settings: MockCloudSettings) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<FastifyRequest>()
    const header = request.headers[MOCK_CLOUD_TOKEN_HEADER]
    const provided = Array.isArray(header) ? header[0] : header
    if (!tokenMatches(provided, this.settings.token))
      throw new UnauthorizedException('模拟云：令牌无效')
    return true
  }
}
