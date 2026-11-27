import { createHash, timingSafeEqual } from 'node:crypto'

import { assertMockCloudConfig, ResTicketConfig } from '~/modules/resource-ticket/resource-ticket.config'

export type MockCloudSettings = ResTicketConfig['mockCloud']

/** 模块初始化时校验：开关打开但令牌缺失或过短时抛错，使进程拒绝启动（KTD10） */
export function mockCloudSettingsFactory(cfg: ResTicketConfig): MockCloudSettings {
  assertMockCloudConfig(cfg)
  return cfg.mockCloud
}

/** 常量时间比较：先取摘要使两侧等长，避免长度差异提前返回 */
export function tokenMatches(provided: string | undefined, expected: string): boolean {
  if (!provided || !expected)
    return false
  const left = createHash('sha256').update(provided).digest()
  const right = createHash('sha256').update(expected).digest()
  return timingSafeEqual(left, right)
}
