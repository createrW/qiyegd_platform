import { Inject, Injectable } from '@nestjs/common'
import axios, { AxiosInstance } from 'axios'

import { MOCK_CLOUD_INSTANCES_PATH, MOCK_CLOUD_TOKEN_HEADER } from '~/modules/mock-cloud/mock-cloud.constants'

import { RES_TICKET_CONFIG, ResTicketConfig } from '../resource-ticket.config'

/**
 * provider 失败分类（U9）。配置类错误不可重试，按最终失败收尾且不计入轮次上限（计划 003 KTD4）；
 * 其余三类按失败处理并进入重试。
 */
export enum ProviderErrorCode {
  /** 调用超时：服务端可能已完成，下一次尝试会以同一幂等键拿到同一实例 */
  TIMEOUT = 'PROVIDER_TIMEOUT',
  /** 连接失败或 5xx */
  UNAVAILABLE = 'PROVIDER_UNAVAILABLE',
  /** 其他非 2xx（如 404、408、409、429）或响应体缺少实例字段 */
  REJECTED = 'PROVIDER_REJECTED',
  /** HTTP 400、401、403、422：鉴权或请求被判非法，重试不会改变结果 */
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

function errorMessageOf(data: unknown): string {
  const error = (data as { error?: { code?: string, message?: string } } | undefined)?.error
  if (error?.message)
    return error.code ? `${error.code} ${error.message}` : error.message
  const message = (data as { message?: string } | undefined)?.message
  return message ?? ''
}

/** 调用模拟云接口（隔离环境内为 http://api:7001）；HTTP 超时取 RES_PROVIDER_TIMEOUT_MS（默认 5000ms） */
@Injectable()
export class CloudProviderClient extends CloudProvider {
  private readonly http: AxiosInstance

  constructor(@Inject(RES_TICKET_CONFIG) private readonly config: ResTicketConfig) {
    super()
    this.http = axios.create({
      baseURL: config.mockCloud.baseUrl,
      timeout: config.providerTimeoutMs,
      validateStatus: () => true,
    })
  }

  async createInstance(request: ProvisionRequest): Promise<ProvisionedInstance> {
    let response: { status: number, data: unknown }
    try {
      response = await this.http.post(MOCK_CLOUD_INSTANCES_PATH, request, {
        headers: { [MOCK_CLOUD_TOKEN_HEADER]: this.config.mockCloud.token },
      })
    }
    catch (error) {
      if (axios.isAxiosError(error) && (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT'))
        throw new ProviderError(ProviderErrorCode.TIMEOUT, `调用开通接口超时（${this.config.providerTimeoutMs}ms）`)
      const reason = axios.isAxiosError(error) ? (error.code ?? error.message) : String((error as Error)?.message ?? error)
      throw new ProviderError(ProviderErrorCode.UNAVAILABLE, `开通接口连接失败：${reason}`)
    }

    const { status, data } = response
    const detail = errorMessageOf(data)
    const suffix = detail ? `：${detail}` : ''
    if (status >= 500)
      throw new ProviderError(ProviderErrorCode.UNAVAILABLE, `开通接口暂不可用（HTTP ${status}）${suffix}`, status)
    if (CONFIG_ERROR_STATUSES.has(status))
      throw new ProviderError(ProviderErrorCode.CONFIG, `开通接口返回配置类错误（HTTP ${status}）${suffix}`, status)
    if (status < 200 || status >= 300)
      throw new ProviderError(ProviderErrorCode.REJECTED, `开通接口拒绝请求（HTTP ${status}）${suffix}`, status)

    const body = data as Partial<ProvisionedInstance> | undefined
    if (!body || typeof body.instanceId !== 'string' || !body.instanceId || typeof body.privateIp !== 'string' || !body.privateIp)
      throw new ProviderError(ProviderErrorCode.REJECTED, `开通接口响应缺少实例字段（HTTP ${status}）`, status)
    return { instanceId: body.instanceId, privateIp: body.privateIp, existing: body.existing === true }
  }
}
