import { loadResTicketConfig, timingViolations } from './resource-ticket.config'

describe('资源工单运行参数', () => {
  describe('等待上限 RES_REDIS_OP_TIMEOUT_MS（计划 002 KTD3）', () => {
    it('缺省为 3000ms，且默认参数满足全部时序不变量', () => {
      const cfg = loadResTicketConfig({})

      expect(cfg.redisOpTimeoutMs).toBe(3000)
      expect(timingViolations(cfg)).toEqual([])
    })

    it('可由环境变量覆盖', () => {
      expect(loadResTicketConfig({ RES_REDIS_OP_TIMEOUT_MS: '1500' }).redisOpTimeoutMs).toBe(1500)
    })

    it.each(['0', '-1', '2.5', 'abc'])('非正整数 %s 在读取配置时即抛错', (raw) => {
      expect(() => loadResTicketConfig({ RES_REDIS_OP_TIMEOUT_MS: raw })).toThrow('RES_REDIS_OP_TIMEOUT_MS 必须是正整数')
    })

    it('不小于执行租约时报告时序违例', () => {
      const equal = loadResTicketConfig({ RES_REDIS_OP_TIMEOUT_MS: '7000', RES_PROVISION_LEASE_MS: '7000' })
      const larger = loadResTicketConfig({ RES_REDIS_OP_TIMEOUT_MS: '8000' })

      expect(timingViolations(equal)).toEqual([expect.stringContaining('Redis 操作等待上限 7000ms 必须小于租约 7000ms')])
      expect(timingViolations(larger)).toEqual([expect.stringContaining('Redis 操作等待上限 8000ms 必须小于租约 7000ms')])
    })
  })
})
