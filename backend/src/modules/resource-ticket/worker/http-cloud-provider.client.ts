import http from 'node:http'
import https from 'node:https'

import { BeforeApplicationShutdown, Inject, Injectable, OnModuleDestroy, Optional } from '@nestjs/common'
import axios, { AxiosInstance } from 'axios'

import { ResMetricsService } from '../observability/res-metrics.service'
import { RES_TICKET_CONFIG, resolveHttpProviderToken, ResTicketConfig } from '../resource-ticket.config'
import { createSsrfHttpAgents, SsrfBlockedError, SsrfPolicyOptions, validateProviderUrl } from '../security/ssrf-guard'
import {
  CloudProvider,
  MAX_PROVIDER_PAYLOAD_BYTES,
  postProvisionWithBounds,
  ProviderError,
  ProviderErrorCode,
  ProvisionedInstance,
  ProvisionRequest,
} from './cloud-provider.client'

function joinProviderUrl(baseUrl: string, createPath: string): string {
  const cleanBase = baseUrl.trim().replace(/\/+$/, '')
  const cleanPath = createPath.trim()
  const normalizedPath = cleanPath.startsWith('/') ? cleanPath : `/${cleanPath}`
  return `${cleanBase}${normalizedPath}`
}

/**
 * 外部 HTTP Provider 驱动（Phase 2）：
 * - 构造期即解析/解密凭据（fail-fast，支持 AES-GCM 密文与密钥轮换）；
 * - 每次请求通过 validateProviderUrl 与 createSsrfHttpAgents（keepAlive: false + createSsrfLookup）防护 SSRF 与 DNS Rebinding；
 * - 强制墙钟级 AbortController 超时与停机取消联动，严禁跟随重定向与超长响应体，日志与异常绝不泄漏明文 token。
 */
@Injectable()
export class HttpCloudProviderClient extends CloudProvider implements BeforeApplicationShutdown, OnModuleDestroy {
  private readonly http: AxiosInstance
  private readonly token: string
  private readonly targetUrl: string
  private readonly ssrfOptions: SsrfPolicyOptions
  private readonly agents: { httpAgent: http.Agent, httpsAgent: https.Agent }
  private readonly shutdownController = new AbortController()

  constructor(
    @Inject(RES_TICKET_CONFIG) private readonly config: ResTicketConfig,
    @Optional() private readonly metrics?: ResMetricsService,
  ) {
    super()
    this.token = resolveHttpProviderToken(config.httpProvider)
    this.ssrfOptions = {
      allowHttp: config.httpProvider.allowHttp,
      allowPrivateCidrs: config.httpProvider.allowPrivateCidrs,
    }
    this.targetUrl = joinProviderUrl(config.httpProvider.baseUrl, config.httpProvider.createPath)
    this.agents = createSsrfHttpAgents(this.ssrfOptions)
    this.http = axios.create({
      timeout: config.providerTimeoutMs,
      maxRedirects: 0,
      maxContentLength: MAX_PROVIDER_PAYLOAD_BYTES,
      maxBodyLength: MAX_PROVIDER_PAYLOAD_BYTES,
      validateStatus: () => true,
      httpAgent: this.agents.httpAgent,
      httpsAgent: this.agents.httpsAgent,
    })
  }

  beforeApplicationShutdown(): void {
    this.shutdownController.abort(new Error('Application shutting down'))
  }

  onModuleDestroy(): void {
    this.shutdownController.abort(new Error('Module destroyed'))
    this.agents.httpAgent.destroy()
    this.agents.httpsAgent.destroy()
  }

  async createInstance(request: ProvisionRequest): Promise<ProvisionedInstance> {
    try {
      validateProviderUrl(this.targetUrl, this.ssrfOptions)
    }
    catch (error) {
      if (error instanceof SsrfBlockedError || (error as { name?: unknown })?.name === 'SsrfBlockedError') {
        this.metrics?.recordSsrfBlocked()
        throw new ProviderError(ProviderErrorCode.CONFIG, '开通接口目标地址被 SSRF 策略拦截')
      }
      throw error
    }

    return postProvisionWithBounds({
      http: this.http,
      url: this.targetUrl,
      request,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Connection: 'close',
      },
      timeoutMs: this.config.providerTimeoutMs,
      shutdownSignal: this.shutdownController.signal,
      knownSecrets: [this.token],
      onSsrfBlocked: () => this.metrics?.recordSsrfBlocked(),
    })
  }
}
