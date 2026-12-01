import net from 'node:net'

import { BeforeApplicationShutdown, Inject, Injectable } from '@nestjs/common'
import axios, { AxiosInstance, AxiosRequestConfig } from 'axios'

import { MOCK_CLOUD_INSTANCES_PATH, MOCK_CLOUD_TOKEN_HEADER } from '~/modules/mock-cloud/mock-cloud.constants'

import { RES_TICKET_CONFIG, ResTicketConfig } from '../resource-ticket.config'
import { SsrfBlockedError } from '../security/ssrf-guard'

export const MAX_PROVIDER_PAYLOAD_BYTES = 65536
const MAX_ERROR_DETAIL_LENGTH = 300

/**
 * provider 失败分类（U9）。配置类错误不可重试，按最终失败收尾且不计入轮次上限（计划 003 KTD4）；
 * 其余三类按失败处理并进入重试。
 */
export enum ProviderErrorCode {
  /** 调用超时：服务端可能已完成，下一次尝试会以同一幂等键拿到同一实例 */
  TIMEOUT = 'PROVIDER_TIMEOUT',
  /** 连接失败或 5xx */
  UNAVAILABLE = 'PROVIDER_UNAVAILABLE',
  /** 其他非 2xx（如 404、408、409、429、3xx）或响应体缺少/非法实例字段 */
  REJECTED = 'PROVIDER_REJECTED',
  /** HTTP 400、401、403、422 或 SSRF 策略拦截：鉴权或请求被判非法，重试不会改变结果 */
  CONFIG = 'PROVIDER_CONFIG',
}

/** 判为配置类错误的 HTTP 状态码 */
const CONFIG_ERROR_STATUSES = new Set([400, 401, 403, 422])

export class ProviderError extends Error {
  constructor(readonly code: ProviderErrorCode, message: string, readonly httpStatus?: number) {
    super(message)
    this.name = 'ProviderError'
  }

  get retryable(): boolean {
    return this.code !== ProviderErrorCode.CONFIG
  }
}

export interface ProvisionRequest {
  idempotencyKey: string
  spec: string
  osImage: string
  ticketId: number
}

export interface ProvisionedInstance {
  instanceId: string
  privateIp: string
  /** 同一幂等键的实例此前已存在 */
  existing: boolean
}

/** 开通接口的抽象，测试中可替换为可控的替身 */
export abstract class CloudProvider {
  abstract createInstance(request: ProvisionRequest): Promise<ProvisionedInstance>
}

function hasControlChars(input: string): boolean {
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i)
    if (code <= 0x1F || code === 0x7F)
      return true
  }
  return false
}

/** 剥离可能泄漏的 Bearer 片段、凭据字段或已知明文 token，并截断超长消息 */
export function sanitizeProviderText(raw: string, knownSecrets: string[] = []): string {
  let text = raw.replace(/[\r\n]+/g, ' ').trim()
  for (const secret of knownSecrets) {
    if (typeof secret === 'string' && secret.length >= 4)
      text = text.split(secret).join('[REDACTED]')
  }
  text = text
    .replace(/Bearer\s+[\w.~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/([?&](?:access_token|token|api_key|apikey|secret|password)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/((?:authorization|x-api-key|x-mock-cloud-token|token|secret|password)\s*[:=]\s*["']?)[^\s"',;]+/gi, '$1[REDACTED]')
  if (text.length > MAX_ERROR_DETAIL_LENGTH)
    return `${text.slice(0, MAX_ERROR_DETAIL_LENGTH)}…`
  return text
}

function safeSerializeValue(value: unknown): string {
  if (value === null || value === undefined)
    return ''
  if (typeof value === 'string')
    return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean')
    return String(value)
  if (Array.isArray(value))
    return value.map(safeSerializeValue).filter(Boolean).join('; ')
  try {
    return JSON.stringify(value)
  }
  catch {
    return '[unserializable]'
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** 安全提取并脱敏厂商错误摘要：兼容嵌套对象与 string[]，避免 [object Object] 与 token 泄漏 */
export function errorMessageOf(data: unknown, knownSecrets: string[] = []): string {
  let raw = ''
  if (typeof data === 'string' || Array.isArray(data)) {
    raw = safeSerializeValue(data)
  }
  else if (isPlainObject(data)) {
    const errorField = data.error
    if (isPlainObject(errorField) && errorField.message !== undefined && errorField.message !== null) {
      const msg = safeSerializeValue(errorField.message)
      const code = typeof errorField.code === 'string' || typeof errorField.code === 'number'
        ? String(errorField.code).trim()
        : ''
      raw = code && msg ? `${code} ${msg}` : (msg || code)
    }
    else if (errorField !== undefined && errorField !== null) {
      raw = safeSerializeValue(errorField)
    }
    else if (data.message !== undefined && data.message !== null) {
      raw = safeSerializeValue(data.message)
    }
    else if (data.errors !== undefined && data.errors !== null) {
      raw = safeSerializeValue(data.errors)
    }
    else if (data.detail !== undefined && data.detail !== null) {
      raw = safeSerializeValue(data.detail)
    }
  }
  return raw ? sanitizeProviderText(raw, knownSecrets) : ''
}

/** 校验 2xx 响应体：必须为非数组纯对象，且 instanceId 与 privateIp 合法 */
export function validateProvisionedResponse(data: unknown, status: number): ProvisionedInstance {
  if (!isPlainObject(data))
    throw new ProviderError(ProviderErrorCode.REJECTED, `开通接口响应缺少实例字段或格式非法（HTTP ${status}）`, status)

  const rawInstanceId = data.instanceId
  const rawPrivateIp = data.privateIp
  if (typeof rawInstanceId !== 'string' || typeof rawPrivateIp !== 'string')
    throw new ProviderError(ProviderErrorCode.REJECTED, `开通接口响应缺少实例字段（HTTP ${status}）`, status)

  const instanceId = rawInstanceId.trim()
  const privateIp = rawPrivateIp.trim()
  if (
    instanceId === ''
    || instanceId.length > 64
    || hasControlChars(instanceId)
    || privateIp === ''
    || privateIp.length > 64
    || net.isIP(privateIp) === 0
  ) {
    throw new ProviderError(ProviderErrorCode.REJECTED, `开通接口响应缺少实例字段或格式非法（HTTP ${status}）`, status)
  }

  return { instanceId, privateIp, existing: data.existing === true }
}

function isSsrfError(error: unknown, depth = 0): boolean {
  if (depth > 3 || typeof error !== 'object' || error === null)
    return false
  if (error instanceof SsrfBlockedError || (error as { name?: unknown }).name === 'SsrfBlockedError')
    return true
  const withCause = error as { cause?: unknown, errors?: unknown[] }
  if (withCause.cause && isSsrfError(withCause.cause, depth + 1))
    return true
  if (Array.isArray(withCause.errors))
    return withCause.errors.some(item => isSsrfError(item, depth + 1))
  return false
}

function isTimeoutOrCanceledError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted || axios.isCancel(error))
    return true
  if (typeof error !== 'object' || error === null)
    return false
  const candidate = error as { code?: unknown, name?: unknown, cause?: unknown }
  if (candidate.code === 'ECONNABORTED' || candidate.code === 'ETIMEDOUT' || candidate.code === 'ERR_CANCELED')
    return true
  if (candidate.name === 'AbortError' || candidate.name === 'CanceledError')
    return true
  return candidate.cause ? isTimeoutOrCanceledError(candidate.cause, signal) : false
}

function isPayloadLimitError(error: unknown): boolean {
  if (!axios.isAxiosError(error))
    return false
  if (error.code === 'ERR_BAD_RESPONSE')
    return true
  return typeof error.message === 'string' && /maxContentLength|maxBodyLength/i.test(error.message)
}

export interface PostProvisionOptions {
  http: AxiosInstance
  url: string
  request: ProvisionRequest
  headers?: Record<string, string>
  timeoutMs: number
  shutdownSignal: AbortSignal
  knownSecrets?: string[]
  onSsrfBlocked?: () => void
  extraConfig?: Omit<AxiosRequestConfig, 'headers' | 'signal' | 'timeout' | 'maxRedirects' | 'maxContentLength' | 'maxBodyLength' | 'validateStatus'>
}

/**
 * 统一执行开通 POST 请求：墙钟级 AbortController 超时、停机取消联动、禁止重定向、响应体上限与响应结构校验。
 */
export async function postProvisionWithBounds(options: PostProvisionOptions): Promise<ProvisionedInstance> {
  const { http, url, request, headers, timeoutMs, shutdownSignal, knownSecrets = [], onSsrfBlocked, extraConfig } = options
  const controller = new AbortController()
  const onShutdown = () => controller.abort(new Error('Application shutting down'))
  if (shutdownSignal.aborted)
    controller.abort(new Error('Application shutting down'))
  else
    shutdownSignal.addEventListener('abort', onShutdown, { once: true })

  const timer = setTimeout(() => controller.abort(new Error('Wall timeout exceeded')), timeoutMs)

  let response: { status: number, data: unknown }
  try {
    response = await http.post(url, request, {
      ...extraConfig,
      headers,
      signal: controller.signal,
      timeout: timeoutMs,
      maxRedirects: 0,
      maxContentLength: MAX_PROVIDER_PAYLOAD_BYTES,
      maxBodyLength: MAX_PROVIDER_PAYLOAD_BYTES,
      validateStatus: () => true,
    })
  }
  catch (error) {
    if (isSsrfError(error)) {
      onSsrfBlocked?.()
      throw new ProviderError(ProviderErrorCode.CONFIG, '开通接口目标地址被 SSRF 策略拦截')
    }
    if (isTimeoutOrCanceledError(error, controller.signal))
      throw new ProviderError(ProviderErrorCode.TIMEOUT, `调用开通接口超时（${timeoutMs}ms）`)
    if (axios.isAxiosError(error) && error.code === 'ERR_FR_TOO_MANY_REDIRECTS')
      throw new ProviderError(ProviderErrorCode.REJECTED, '开通接口返回重定向，已拒绝跟随')
    if (isPayloadLimitError(error))
      throw new ProviderError(ProviderErrorCode.REJECTED, `开通接口响应体超过 ${MAX_PROVIDER_PAYLOAD_BYTES} 字节限制`)

    const rawReason = axios.isAxiosError(error) ? (error.code ?? error.message) : String((error as Error)?.message ?? error)
    const reason = sanitizeProviderText(rawReason, knownSecrets) || 'unknown'
    throw new ProviderError(ProviderErrorCode.UNAVAILABLE, `开通接口连接失败：${reason}`)
  }
  finally {
    clearTimeout(timer)
    shutdownSignal.removeEventListener('abort', onShutdown)
  }

  const { status, data } = response
  if (status >= 300 && status < 400)
    throw new ProviderError(ProviderErrorCode.REJECTED, `开通接口返回重定向（HTTP ${status}），已拒绝跟随`, status)

  const detail = errorMessageOf(data, knownSecrets)
  const suffix = detail ? `：${detail}` : ''
  if (status >= 500)
    throw new ProviderError(ProviderErrorCode.UNAVAILABLE, `开通接口暂不可用（HTTP ${status}）${suffix}`, status)
  if (CONFIG_ERROR_STATUSES.has(status))
    throw new ProviderError(ProviderErrorCode.CONFIG, `开通接口返回配置类错误（HTTP ${status}）${suffix}`, status)
  if (status < 200 || status >= 300)
    throw new ProviderError(ProviderErrorCode.REJECTED, `开通接口拒绝请求（HTTP ${status}）${suffix}`, status)

  if (typeof data === 'string' && Buffer.byteLength(data, 'utf8') > MAX_PROVIDER_PAYLOAD_BYTES)
    throw new ProviderError(ProviderErrorCode.REJECTED, `开通接口响应体超过 ${MAX_PROVIDER_PAYLOAD_BYTES} 字节限制`, status)

  return validateProvisionedResponse(data, status)
}

/** 调用模拟云接口（隔离环境内为 http://api:7001）；HTTP 超时取 RES_PROVIDER_TIMEOUT_MS（默认 5000ms） */
@Injectable()
export class CloudProviderClient extends CloudProvider implements BeforeApplicationShutdown {
  private readonly http: AxiosInstance
  private readonly shutdownController = new AbortController()

  constructor(@Inject(RES_TICKET_CONFIG) private readonly config: ResTicketConfig) {
    super()
    this.http = axios.create({
      baseURL: config.mockCloud.baseUrl,
      timeout: config.providerTimeoutMs,
      maxRedirects: 0,
      maxContentLength: MAX_PROVIDER_PAYLOAD_BYTES,
      maxBodyLength: MAX_PROVIDER_PAYLOAD_BYTES,
      validateStatus: () => true,
    })
  }

  beforeApplicationShutdown(): void {
    this.shutdownController.abort(new Error('Application shutting down'))
  }

  async createInstance(request: ProvisionRequest): Promise<ProvisionedInstance> {
    return postProvisionWithBounds({
      http: this.http,
      url: MOCK_CLOUD_INSTANCES_PATH,
      request,
      headers: { [MOCK_CLOUD_TOKEN_HEADER]: this.config.mockCloud.token },
      timeoutMs: this.config.providerTimeoutMs,
      shutdownSignal: this.shutdownController.signal,
      knownSecrets: this.config.mockCloud.token ? [this.config.mockCloud.token] : [],
    })
  }
}
