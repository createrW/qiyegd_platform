import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'

export interface SsrfPolicyOptions {
  /** 是否允许明文 http: 协议；默认 false（仅允许 https:） */
  allowHttp?: boolean
  /** 显式放行的私网/环回 CIDR 白名单；永远不可放行云元数据地址 */
  allowPrivateCidrs?: string[]
  /** 允许的目标端口列表；不传则放行 1-65535 */
  allowedPorts?: number[]
}

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SsrfBlockedError'
    Object.setPrototypeOf(this, SsrfBlockedError.prototype)
  }
}

type ParsedCidr =
  | { family: 4, network: number, prefix: number }
  | { family: 6, network: bigint, prefix: number }

function hasControlChars(input: string): boolean {
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    if (code <= 0x1F || code === 0x7F)
      return true
  }
  return false
}

function parseIpv4ToUint32(ip: string): number | null {
  if (net.isIPv4(ip) === false)
    return null
  const parts = ip.split('.')
  if (parts.length !== 4)
    return null
  let value = 0
  for (const part of parts) {
    const octet = Number(part)
    if (!Number.isInteger(octet) || octet < 0 || octet > 255)
      return null
    value = ((value << 8) | octet) >>> 0
  }
  return value >>> 0
}

function parseIpv6ToBigInt(ip: string): bigint | null {
  if (net.isIPv6(ip) === false)
    return null

  let hexOnly = ip.toLowerCase()
  if (hexOnly.includes('.')) {
    const lastColon = hexOnly.lastIndexOf(':')
    if (lastColon === -1)
      return null
    const prefixPart = hexOnly.slice(0, lastColon)
    const ipv4Part = hexOnly.slice(lastColon + 1)
    const ipv4Num = parseIpv4ToUint32(ipv4Part)
    if (ipv4Num === null)
      return null
    const hi = ((ipv4Num >>> 16) & 0xFFFF).toString(16)
    const lo = (ipv4Num & 0xFFFF).toString(16)
    hexOnly = `${prefixPart}:${hi}:${lo}`
  }

  const halves = hexOnly.split('::')
  if (halves.length > 2)
    return null

  let groups: string[]
  if (halves.length === 2) {
    const left = halves[0] === '' ? [] : halves[0].split(':')
    const right = halves[1] === '' ? [] : halves[1].split(':')
    const missing = 8 - left.length - right.length
    if (missing < 1)
      return null
    groups = [...left, ...Array.from({ length: missing }, () => '0'), ...right]
  }
  else {
    groups = hexOnly.split(':')
  }

  if (groups.length !== 8)
    return null

  let result = 0n
  for (const group of groups) {
    if (group === '' || group.length > 4)
      return null
    const value = Number.parseInt(group, 16)
    if (!Number.isInteger(value) || value < 0 || value > 0xFFFF)
      return null
    result = (result << 16n) | BigInt(value)
  }
  return result
}

function ipv4InCidr(ip: number, network: number, prefix: number): boolean {
  if (prefix === 0)
    return true
  const mask = (0xFFFFFFFF << (32 - prefix)) >>> 0
  return ((ip & mask) >>> 0) === ((network & mask) >>> 0)
}

function ipv6InCidr(ip: bigint, network: bigint, prefix: number): boolean {
  if (prefix === 0)
    return true
  const shift = BigInt(128 - prefix)
  return (ip >> shift) === (network >> shift)
}

function mustIpv4Cidr(cidr: string): { family: 4, network: number, prefix: number } {
  const parsed = parseCidr(cidr)
  if (!parsed || parsed.family !== 4)
    throw new Error(`Invalid built-in IPv4 CIDR: ${cidr}`)
  return parsed
}

function mustIpv6Cidr(cidr: string): { family: 6, network: bigint, prefix: number } {
  const parsed = parseCidr(cidr)
  if (!parsed || parsed.family !== 6)
    throw new Error(`Invalid built-in IPv6 CIDR: ${cidr}`)
  return parsed
}

function parseCidr(rawCidr: string): ParsedCidr | null {
  if (typeof rawCidr !== 'string')
    return null
  const trimmed = rawCidr.trim()
  if (trimmed === '')
    return null

  const slashIdx = trimmed.indexOf('/')
  const rawAddr = slashIdx === -1 ? trimmed : trimmed.slice(0, slashIdx)
  const bareAddr = stripBrackets(rawAddr)
  const ipVersion = net.isIP(bareAddr)
  if (ipVersion === 0)
    return null

  if (ipVersion === 4) {
    const ipv4 = parseIpv4ToUint32(bareAddr)
    if (ipv4 === null)
      return null
    const prefix = slashIdx === -1 ? 32 : Number(trimmed.slice(slashIdx + 1))
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32)
      return null
    return { family: 4, network: ipv4, prefix }
  }

  const ipv6 = parseIpv6ToBigInt(bareAddr)
  if (ipv6 === null)
    return null
  const prefix = slashIdx === -1 ? 128 : Number(trimmed.slice(slashIdx + 1))
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128)
    return null
  return { family: 6, network: ipv6, prefix }
}

function stripBrackets(host: string): string {
  if (host.startsWith('[') && host.endsWith(']'))
    return host.slice(1, -1)
  return host
}

/** 永久禁止的云元数据网段，任何情况下均不可被 allowPrivateCidrs 放行 */
const HARD_DENY_IPV4_METADATA = mustIpv4Cidr('169.254.0.0/16')
const HARD_DENY_IPV6_METADATA = mustIpv6Cidr('fd00:ec2::254/128')

/** 默认禁止的 IPv4 网段 */
const BLOCKED_IPV4_CIDRS = [
  '0.0.0.0/8', // 未指定
  '10.0.0.0/8', // RFC 1918 私网
  '100.64.0.0/10', // CGNAT RFC 6598
  '127.0.0.0/8', // 环回
  '169.254.0.0/16', // 链路本地 / 云元数据
  '172.16.0.0/12', // RFC 1918 私网
  '192.168.0.0/16', // RFC 1918 私网
  '224.0.0.0/4', // 多播
  '240.0.0.0/4', // 保留地址（含 255.255.255.255）
].map(mustIpv4Cidr)

/** 默认禁止的 IPv6 网段（::ffff:0:0/96 通过提取嵌套 IPv4 校验） */
const BLOCKED_IPV6_CIDRS = [
  '::/128', // 未指定
  '::1/128', // 环回
  '64:ff9b::/96', // NAT64
  '64:ff9b:1::/48', // NAT64 local-use
  '100::/64', // Discard-Only
  '2001::/32', // Teredo
  '2002::/16', // 6to4
  'fc00::/7', // ULA
  'fe80::/10', // 链路本地
  'fec0::/10', // 已废弃 Site-Local
  'ff00::/8', // 多播
].map(mustIpv6Cidr)

const IPV6_COMPAT_PREFIX_CIDR = mustIpv6Cidr('::/96')
const IPV6_NAT64_PREFIX_CIDR = mustIpv6Cidr('64:ff9b::/96')
const IPV6_6TO4_PREFIX_CIDR = mustIpv6Cidr('2002::/16')

function compileAllowList(allowPrivateCidrs?: string[]): ParsedCidr[] {
  if (!Array.isArray(allowPrivateCidrs) || allowPrivateCidrs.length === 0)
    return []
  const compiled: ParsedCidr[] = []
  for (const cidr of allowPrivateCidrs) {
    const parsed = parseCidr(cidr)
    if (parsed)
      compiled.push(parsed)
  }
  return compiled
}

function isIpv4Blocked(ipv4: number, allowList: ParsedCidr[]): boolean {
  // 云元数据 169.254.0.0/16 优先级最高，任何白名单均不可放行
  if (ipv4InCidr(ipv4, HARD_DENY_IPV4_METADATA.network, HARD_DENY_IPV4_METADATA.prefix))
    return true

  for (const allowed of allowList) {
    if (allowed.family === 4 && ipv4InCidr(ipv4, allowed.network, allowed.prefix))
      return false
  }

  return BLOCKED_IPV4_CIDRS.some(cidr => ipv4InCidr(ipv4, cidr.network, cidr.prefix))
}

function isIpv6Blocked(ipv6: bigint, allowList: ParsedCidr[]): boolean {
  // IPv4 映射地址 ::ffff:<ipv4>：提取低 32 位 IPv4 按 IPv4 规则校验
  if ((ipv6 >> 32n) === 0xFFFFn) {
    const embeddedIpv4 = Number(ipv6 & 0xFFFFFFFFn) >>> 0
    return isIpv4Blocked(embeddedIpv4, allowList)
  }

  // 云元数据 fd00:ec2::254 永远不可被白名单放行
  if (ipv6InCidr(ipv6, HARD_DENY_IPV6_METADATA.network, HARD_DENY_IPV6_METADATA.prefix))
    return true

  // 嵌入 IPv4 的 NAT64 / 6to4 / IPv4-compatible 若携带 169.254.0.0/16 同样永久拦截
  if (ipv6InCidr(ipv6, IPV6_NAT64_PREFIX_CIDR.network, IPV6_NAT64_PREFIX_CIDR.prefix)) {
    const embeddedIpv4 = Number(ipv6 & 0xFFFFFFFFn) >>> 0
    if (ipv4InCidr(embeddedIpv4, HARD_DENY_IPV4_METADATA.network, HARD_DENY_IPV4_METADATA.prefix))
      return true
  }
  if (ipv6InCidr(ipv6, IPV6_6TO4_PREFIX_CIDR.network, IPV6_6TO4_PREFIX_CIDR.prefix)) {
    const embeddedIpv4 = Number((ipv6 >> 80n) & 0xFFFFFFFFn) >>> 0
    if (ipv4InCidr(embeddedIpv4, HARD_DENY_IPV4_METADATA.network, HARD_DENY_IPV4_METADATA.prefix))
      return true
  }

  for (const allowed of allowList) {
    if (allowed.family === 6 && ipv6InCidr(ipv6, allowed.network, allowed.prefix))
      return false
  }

  // 除去 :: 和 ::1 之外的旧式 IPv4-compatible (::/96) 也直接拦截，防止 ::127.0.0.1 绕过
  if (ipv6InCidr(ipv6, IPV6_COMPAT_PREFIX_CIDR.network, IPV6_COMPAT_PREFIX_CIDR.prefix))
    return true

  return BLOCKED_IPV6_CIDRS.some(cidr => ipv6InCidr(ipv6, cidr.network, cidr.prefix))
}

/**
 * 校验单个 IP 地址是否属于禁止访问范围（fail-closed：无法解析或含 zone id 一律拦截）。
 */
export function isIpBlocked(ip: string, allowPrivateCidrs?: string[]): boolean {
  if (typeof ip !== 'string')
    return true
  const bare = stripBrackets(ip.trim())
  if (bare === '' || bare.includes('%'))
    return true

  const allowList = compileAllowList(allowPrivateCidrs)
  const ipVersion = net.isIP(bare)
  if (ipVersion === 4) {
    const ipv4 = parseIpv4ToUint32(bare)
    return ipv4 === null ? true : isIpv4Blocked(ipv4, allowList)
  }
  if (ipVersion === 6) {
    const ipv6 = parseIpv6ToBigInt(bare)
    return ipv6 === null ? true : isIpv6Blocked(ipv6, allowList)
  }
  return true
}

function hasRawUserInfo(rawUrl: string): boolean {
  const schemeEnd = rawUrl.indexOf('://')
  if (schemeEnd === -1)
    return false
  const rest = rawUrl.slice(schemeEnd + 3)
  const authorityEnd = rest.search(/[/?#]/)
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd)
  return authority.includes('@')
}

/**
 * 校验外部 Provider URL 的协议、认证片段、端口与字面量 IP 安全性。
 * 默认仅允许 `https:`；仅当 `options.allowHttp === true` 时放行 `http:`。
 */
export function validateProviderUrl(rawUrl: string, options?: SsrfPolicyOptions): URL {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '' || hasControlChars(rawUrl))
    throw new SsrfBlockedError('Provider URL 非法或包含控制字符')

  if (hasRawUserInfo(rawUrl))
    throw new SsrfBlockedError('Provider URL 禁止包含 userinfo（username:password@）')

  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  }
  catch {
    throw new SsrfBlockedError('Provider URL 格式无法解析')
  }

  if (parsed.username !== '' || parsed.password !== '')
    throw new SsrfBlockedError('Provider URL 禁止包含 userinfo（username:password@）')

  const allowHttp = options?.allowHttp === true
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:'))
    throw new SsrfBlockedError(`禁止的 Provider URL 协议：${parsed.protocol}`)

  const effectivePort = parsed.port !== ''
    ? Number(parsed.port)
    : (parsed.protocol === 'https:' ? 443 : 80)

  if (!Number.isInteger(effectivePort) || effectivePort < 1 || effectivePort > 65535)
    throw new SsrfBlockedError('Provider URL 端口不在合法范围（1-65535）')

  if (options?.allowedPorts !== undefined && !options.allowedPorts.includes(effectivePort))
    throw new SsrfBlockedError(`Provider URL 端口 ${effectivePort} 不在允许列表内`)

  const bareHost = stripBrackets(parsed.hostname)
  if (bareHost === '')
    throw new SsrfBlockedError('Provider URL 缺少主机名')

  if (bareHost.includes('%') || net.isIP(bareHost) !== 0) {
    if (isIpBlocked(bareHost, options?.allowPrivateCidrs))
      throw new SsrfBlockedError(`Provider URL 目标 IP 被 SSRF 策略拦截：${bareHost}`)
  }

  return parsed
}

export interface SsrfLookupFunction {
  (
    hostname: string,
    options: dns.LookupOptions,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | dns.LookupAddress[],
      family?: number,
    ) => void,
  ): void
  (
    hostname: string,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string,
      family?: number,
    ) => void,
  ): void
}

export type DnsLookupLike = (
  hostname: string,
  options: dns.LookupAllOptions,
  callback: (
    err: NodeJS.ErrnoException | null,
    address: string | dns.LookupAddress[],
    family?: number,
  ) => void,
) => void

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address?: string | dns.LookupAddress[],
  family?: number,
) => void

/**
 * 构建带 SSRF 与 DNS Rebinding 防护的自定义 DNS lookup 函数。
 * 强制向底层 dnsLookup 请求 `all: true` 全部解析结果，任一 IP 命中禁止范围即抛 SsrfBlockedError。
 */
export function createSsrfLookup(
  options?: SsrfPolicyOptions,
  dnsLookup: DnsLookupLike = dns.lookup as unknown as DnsLookupLike,
): SsrfLookupFunction {
  const allowPrivateCidrs = options?.allowPrivateCidrs

  const guardedLookup = (
    hostname: string,
    optsOrCb: dns.LookupOptions | LookupCallback,
    maybeCb?: LookupCallback,
  ): void => {
    const callerProvidedOptions = typeof optsOrCb !== 'function'
    const callerOpts: dns.LookupOptions = callerProvidedOptions ? (optsOrCb ?? {}) : {}
    const callback: LookupCallback = callerProvidedOptions ? maybeCb! : optsOrCb

    const bareHost = stripBrackets((hostname ?? '').trim())
    if (bareHost === '') {
      callback(new SsrfBlockedError('DNS 查询主机名为空'))
      return
    }

    if (bareHost.includes('%') || net.isIP(bareHost) !== 0) {
      if (isIpBlocked(bareHost, allowPrivateCidrs)) {
        callback(new SsrfBlockedError(`目标 IP 被 SSRF 策略拦截：${bareHost}`))
        return
      }
      const family = net.isIPv6(bareHost) ? 6 : 4
      if (callerOpts.all === true) {
        callback(null, [{ address: bareHost, family }])
      }
      else {
        callback(null, bareHost, family)
      }
      return
    }

    const forceAllOpts: dns.LookupAllOptions = {
      ...callerOpts,
      all: true,
    }

    dnsLookup(bareHost, forceAllOpts, (err, addressOrList, familyFallback) => {
      if (err) {
        callback(err)
        return
      }

      let entries: dns.LookupAddress[]
      if (Array.isArray(addressOrList)) {
        entries = addressOrList
      }
      else if (typeof addressOrList === 'string') {
        entries = [{
          address: addressOrList,
          family: typeof familyFallback === 'number'
            ? familyFallback
            : (net.isIPv6(addressOrList) ? 6 : 4),
        }]
      }
      else {
        callback(new SsrfBlockedError(`DNS 解析未返回有效地址：${bareHost}`))
        return
      }

      if (entries.length === 0) {
        callback(new SsrfBlockedError(`DNS 解析结果为空：${bareHost}`))
        return
      }

      for (const entry of entries) {
        if (!entry || isIpBlocked(entry.address, allowPrivateCidrs)) {
          callback(new SsrfBlockedError(`DNS 解析包含被 SSRF 策略拦截的地址：${entry?.address ?? 'unknown'}`))
          return
        }
      }

      if (callerOpts.all === true) {
        callback(null, entries)
      }
      else {
        callback(null, entries[0].address, entries[0].family)
      }
    })
  }

  return guardedLookup as SsrfLookupFunction
}

/**
 * 创建同时注入 SSRF 防护 lookup 钩子的 httpAgent 与 httpsAgent。
 */
export function createSsrfHttpAgents(options?: SsrfPolicyOptions): {
  httpAgent: http.Agent
  httpsAgent: https.Agent
} {
  const lookup = createSsrfLookup(options)
  return {
    httpAgent: new http.Agent({ lookup }),
    httpsAgent: new https.Agent({ lookup }),
  }
}
