import type dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'

import {
  createSsrfHttpAgents,
  createSsrfLookup,
  isIpBlocked,
  SsrfBlockedError,
  validateProviderUrl,
} from './ssrf-guard'

describe('ssrf-guard', () => {
  describe('isIpBlocked', () => {
    it('默认拦截全部 IPv4 禁止网段与非法输入', () => {
      const blockedIpv4 = [
        '127.0.0.1',
        '127.255.255.254',
        '10.0.0.1',
        '10.255.255.255',
        '172.16.0.1',
        '172.31.255.254',
        '192.168.0.1',
        '192.168.255.255',
        '169.254.0.1',
        '169.254.169.254',
        '100.64.0.1',
        '100.127.255.254',
        '0.0.0.0',
        '0.1.2.3',
        '224.0.0.1',
        '239.255.255.255',
        '240.0.0.1',
        '255.255.255.255',
        '',
        'not-an-ip',
        '0177.0.0.1',
      ]
      for (const ip of blockedIpv4)
        expect(isIpBlocked(ip)).toBe(true)
    })

    it('默认拦截全部 IPv6 禁止网段及 IPv4 映射/嵌入地址', () => {
      const blockedIpv6 = [
        '::1',
        '::',
        'fc00::1',
        'fd00::1',
        'fd00:ec2::254',
        'fe80::1',
        'fe80::1%eth0',
        'ff02::1',
        '::ffff:127.0.0.1',
        '::ffff:10.0.0.1',
        '::ffff:172.16.5.4',
        '::ffff:192.168.1.1',
        '::ffff:169.254.169.254',
        '::ffff:7f00:1',
        '::127.0.0.1',
        '64:ff9b::10.0.0.1',
        '64:ff9b::169.254.169.254',
        '2002:7f00:0001::',
        '2001::1',
        '100::1',
      ]
      for (const ip of blockedIpv6)
        expect(isIpBlocked(ip)).toBe(true)
    })

    it('放行常规公网 IPv4、IPv6 与映射公网 IPv4', () => {
      const allowedPublic = [
        '8.8.8.8',
        '93.184.216.34',
        '172.15.255.255',
        '172.32.0.1',
        '100.63.255.255',
        '100.128.0.1',
        '2606:4700:4700::1111',
        '2001:4860:4860::8888',
        '::ffff:93.184.216.34',
      ]
      for (const ip of allowedPublic)
        expect(isIpBlocked(ip)).toBe(false)
    })

    it('配置 allowPrivateCidrs 可放行指定私网/环回，但云元数据 169.254.169.254 与 fd00:ec2::254 永远被封', () => {
      const allowCidrs = [
        '10.0.0.0/8',
        '192.168.1.0/24',
        '127.0.0.1/32',
        '169.254.0.0/16',
        'fd00::/8',
        '0.0.0.0/0',
      ]

      expect(isIpBlocked('10.1.2.3', allowCidrs)).toBe(false)
      expect(isIpBlocked('192.168.1.25', allowCidrs)).toBe(false)
      expect(isIpBlocked('127.0.0.1', allowCidrs)).toBe(false)
      expect(isIpBlocked('::ffff:10.1.2.3', allowCidrs)).toBe(false)
      expect(isIpBlocked('fd12:3456::1', allowCidrs)).toBe(false)

      // 即使试图在白名单写 169.254.0.0/16、fd00::/8 或 0.0.0.0/0，云元数据仍永久拦截
      expect(isIpBlocked('169.254.169.254', allowCidrs)).toBe(true)
      expect(isIpBlocked('169.254.170.2', allowCidrs)).toBe(true)
      expect(isIpBlocked('::ffff:169.254.169.254', allowCidrs)).toBe(true)
      expect(isIpBlocked('fd00:ec2::254', allowCidrs)).toBe(true)
      expect(isIpBlocked('64:ff9b::169.254.169.254', allowCidrs)).toBe(true)
      expect(isIpBlocked('2002:a9fe:a9fe::', allowCidrs)).toBe(true)
    })

    it('非法白名单 CIDR 不会意外放行私网地址', () => {
      expect(isIpBlocked('10.0.0.1', ['invalid-cidr', '10.0.0.1/99'])).toBe(true)
    })
  })

  describe('validateProviderUrl', () => {
    it('默认仅允许 https，禁止 http 与其他危险协议', () => {
      const ok = validateProviderUrl('https://cloud.example.com/v1/provision')
      expect(ok.hostname).toBe('cloud.example.com')

      expect(() => validateProviderUrl('http://cloud.example.com/v1/provision')).toThrow(SsrfBlockedError)
      expect(() => validateProviderUrl('file:///etc/passwd')).toThrow(SsrfBlockedError)
      expect(() => validateProviderUrl('gopher://cloud.example.com:70/1')).toThrow(SsrfBlockedError)
      expect(() => validateProviderUrl('ftp://cloud.example.com/file')).toThrow(SsrfBlockedError)

      const allowedHttp = validateProviderUrl('http://cloud.example.com/v1/provision', { allowHttp: true })
      expect(allowedHttp.protocol).toBe('http:')
    })

    it('禁止任何形式的 userinfo（username:password@）与控制字符', () => {
      for (const badUrl of [
        'https://user:pass@cloud.example.com/api',
        'https://user@cloud.example.com/api',
        'https://:pass@cloud.example.com/api',
        'https://@cloud.example.com/api',
        'https://cloud.example.com/api\r\nInjected: true',
      ]) {
        expect(() => validateProviderUrl(badUrl)).toThrow(SsrfBlockedError)
      }
    })

    it('校验合法端口范围与 allowedPorts 白名单', () => {
      expect(() => validateProviderUrl('https://cloud.example.com:0/api')).toThrow(SsrfBlockedError)
      expect(() => validateProviderUrl('https://cloud.example.com:65536/api')).toThrow(SsrfBlockedError)
      expect(() => validateProviderUrl('https://cloud.example.com:8443/api', { allowedPorts: [443] })).toThrow(SsrfBlockedError)

      const okDefaultPort = validateProviderUrl('https://cloud.example.com/api', { allowedPorts: [443] })
      expect(okDefaultPort.hostname).toBe('cloud.example.com')

      const okCustomPort = validateProviderUrl('https://cloud.example.com:8443/api', { allowedPorts: [443, 8443] })
      expect(okCustomPort.port).toBe('8443')
    })

    it('拦截字面量私网、环回、十六进制/十进制混淆 IP 与云元数据 URL', () => {
      for (const badUrl of [
        'https://127.0.0.1/api',
        'https://0x7f000001/api',
        'https://2130706433/api',
        'https://[::1]/api',
        'https://[::ffff:127.0.0.1]/api',
        'https://169.254.169.254/latest/meta-data',
        'https://[fd00:ec2::254]/latest/meta-data',
      ]) {
        expect(() => validateProviderUrl(badUrl)).toThrow(SsrfBlockedError)
      }

      const allowedInternal = validateProviderUrl('http://10.20.30.40:8080/mock', {
        allowHttp: true,
        allowPrivateCidrs: ['10.20.0.0/16'],
      })
      expect(allowedInternal.hostname).toBe('10.20.30.40')

      expect(() => validateProviderUrl('http://169.254.169.254/latest/meta-data', {
        allowHttp: true,
        allowPrivateCidrs: ['169.254.0.0/16'],
      })).toThrow(SsrfBlockedError)
    })
  })

  describe('createSsrfLookup 与 DNS Rebinding 防护', () => {
    it('强制以 all: true 查询全部 DNS 记录；多记录中任一含私网 IP 立即拦截', (done) => {
      const mockDnsLookup = jest.fn((_hostname: string, opts: dns.LookupAllOptions, cb: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void) => {
        expect(opts.all).toBe(true)
        cb(null, [
          { address: '93.184.216.34', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ])
      })

      const lookup = createSsrfLookup({}, mockDnsLookup)
      lookup('rebind.attacker.example', { family: 4 }, (err) => {
        expect(err).toBeInstanceOf(SsrfBlockedError)
        expect(mockDnsLookup).toHaveBeenCalledTimes(1)
        done()
      })
    })

    it('多记录中包含 IPv6 映射私网或云元数据同样拦截', (done) => {
      const mockDnsLookup = jest.fn((_hostname: string, _opts: dns.LookupAllOptions, cb: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void) => {
        cb(null, [
          { address: '2606:4700:4700::1111', family: 6 },
          { address: '::ffff:169.254.169.254', family: 6 },
        ])
      })

      const lookup = createSsrfLookup({ allowPrivateCidrs: ['169.254.0.0/16'] }, mockDnsLookup)
      lookup('imds.rebind.example', { all: true }, (err) => {
        expect(err).toBeInstanceOf(SsrfBlockedError)
        done()
      })
    })

    it('全部解析结果均为合法公网或受允许私网 CIDR 时正常放行（兼容单地址与 all: true）', (done) => {
      const mockDnsLookup = jest.fn((_hostname: string, _opts: dns.LookupAllOptions, cb: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void) => {
        cb(null, [
          { address: '10.10.0.5', family: 4 },
          { address: '93.184.216.34', family: 4 },
        ])
      })

      const lookup = createSsrfLookup({ allowPrivateCidrs: ['10.10.0.0/16'] }, mockDnsLookup)

      lookup('provider.internal.example', (err, address, family) => {
        expect(err).toBeNull()
        expect(address).toBe('10.10.0.5')
        expect(family).toBe(4)

        lookup('provider.internal.example', { all: true }, (errAll, addresses) => {
          expect(errAll).toBeNull()
          expect(addresses).toEqual([
            { address: '10.10.0.5', family: 4 },
            { address: '93.184.216.34', family: 4 },
          ])
          done()
        })
      })
    })

    it('字面量危险 IP 传入 lookup 时直接拦截而不依赖底层 DNS', (done) => {
      const mockDnsLookup = jest.fn()
      const lookup = createSsrfLookup({}, mockDnsLookup)
      lookup('169.254.169.254', { all: true }, (err) => {
        expect(err).toBeInstanceOf(SsrfBlockedError)
        expect(mockDnsLookup).not.toHaveBeenCalled()
        done()
      })
    })

    it('createSsrfHttpAgents 返回挂载自定义 lookup 的 httpAgent 与 httpsAgent', () => {
      const { httpAgent, httpsAgent } = createSsrfHttpAgents({ allowPrivateCidrs: ['10.0.0.0/8'] })
      expect(httpAgent).toBeInstanceOf(http.Agent)
      expect(httpsAgent).toBeInstanceOf(https.Agent)
      expect(typeof (httpAgent as unknown as { options: { lookup?: unknown } }).options.lookup).toBe('function')
      expect(typeof (httpsAgent as unknown as { options: { lookup?: unknown } }).options.lookup).toBe('function')
      httpAgent.destroy()
      httpsAgent.destroy()
    })
  })
})
