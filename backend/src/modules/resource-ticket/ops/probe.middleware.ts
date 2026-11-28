import { IncomingMessage, ServerResponse } from 'node:http'

import { Injectable, NestMiddleware } from '@nestjs/common'

import { ProbeService } from './probe.service'

/** 探针路径（全局前缀 api 由 Nest 自动加在中间件路径前） */
export const HEALTHZ_PATH = 'healthz'
export const READYZ_PATH = 'readyz'

function reply(res: ServerResponse, statusCode: number, body: unknown): void {
  res.statusCode = statusCode
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

/**
 * 探针中间件（计划 003 KTD12）：直接写 JSON 响应、不调用 next，请求因此不进入路由，
 * 不经过全局鉴权守卫（它在判断公开路由之前就会查 Redis 里的令牌黑名单）、限流、拦截器与异常过滤器。
 * Fastify 下中间件由 middie 执行，响应结束后 middie 不再继续后续处理。
 */
@Injectable()
export class HealthzMiddleware implements NestMiddleware {
  use(_req: IncomingMessage, res: ServerResponse): void {
    // 存活：进程能处理请求即可，不检查依赖，依赖故障时也返回 200
    reply(res, 200, { status: 'ok' })
  }
}

@Injectable()
export class ReadyzMiddleware implements NestMiddleware {
  constructor(private readonly probes: ProbeService) {}

  async use(_req: IncomingMessage, res: ServerResponse): Promise<void> {
    const report = await this.probes.readiness()
    reply(res, report.status === 'ok' ? 200 : 503, report)
  }
}
