import { ticketPayloadHash } from './request-hash'

const base = { spec: 'small', osImage: 'debian-12', durationDays: 7, purpose: '联调环境' }

describe('提交内容哈希', () => {
  it('字段顺序不同但取值相同得到同一哈希', () => {
    const reordered = { purpose: '联调环境', durationDays: 7, osImage: 'debian-12', spec: 'small' }
    expect(ticketPayloadHash(reordered)).toBe(ticketPayloadHash(base))
  })

  it('任一业务字段变化都会得到不同的哈希', () => {
    const original = ticketPayloadHash(base)
    expect(ticketPayloadHash({ ...base, spec: 'large' })).not.toBe(original)
    expect(ticketPayloadHash({ ...base, osImage: 'rocky-9' })).not.toBe(original)
    expect(ticketPayloadHash({ ...base, durationDays: 8 })).not.toBe(original)
    expect(ticketPayloadHash({ ...base, purpose: '压测环境' })).not.toBe(original)
  })

  it('白名单外的字段不影响哈希', () => {
    const withExtra = { ...base, status: 'PROVISIONED', applicantDeptId: 102 } as typeof base
    expect(ticketPayloadHash(withExtra)).toBe(ticketPayloadHash(base))
  })

  it('用途首尾空白不影响哈希，输出为 64 位十六进制', () => {
    expect(ticketPayloadHash({ ...base, purpose: '  联调环境  ' })).toBe(ticketPayloadHash(base))
    expect(ticketPayloadHash(base)).toMatch(/^[0-9a-f]{64}$/)
  })
})
