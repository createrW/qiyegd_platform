import axios, { AxiosInstance } from 'axios'

import { loadResTicketConfig } from '../resource-ticket.config'
import { CloudProviderClient, ProviderError } from './cloud-provider.client'

const request = { idempotencyKey: 'ticket-1', spec: 'small', osImage: 'debian-12', ticketId: 1 }

/** 让客户端内部的 axios 实例按给定结果返回：一次 HTTP 响应，或一次请求错误 */
function clientWith(outcome: { status: number, data?: unknown } | { error: unknown }): CloudProviderClient {
  const post = jest.fn(async () => {
    if ('error' in outcome)
      throw outcome.error
    return { status: outcome.status, data: outcome.data ?? {} }
  })
  jest.spyOn(axios, 'create').mockReturnValue({ post } as unknown as AxiosInstance)
  return new CloudProviderClient(loadResTicketConfig({}))
}

async function classify(outcome: Parameters<typeof clientWith>[0]): Promise<ProviderError> {
  const error = await clientWith(outcome).createInstance(request).then(() => null, (caught: unknown) => caught)
  expect(error).toBeInstanceOf(ProviderError)
  return error as ProviderError
}

const axiosError = (code: string) => Object.assign(new Error(code), { isAxiosError: true, code })

describe('开通接口的错误分类（计划 003 KTD4）', () => {
  afterEach(() => jest.restoreAllMocks())

  it.each([400, 401, 403, 422])('状态码 %i 归为配置类错误 PROVIDER_CONFIG，不可重试，错误上带 HTTP 状态码', async (status) => {
    const error = await classify({ status, data: { error: { code: 'BAD_CREDENTIALS', message: '凭据无效' } } })
    expect(error.code).toBe('PROVIDER_CONFIG')
    expect(error.retryable).toBe(false)
    expect(error.httpStatus).toBe(status)
    expect(error.message).toContain(`HTTP ${status}`)
  })

  it.each([
    [404, 'PROVIDER_REJECTED'],
    [408, 'PROVIDER_REJECTED'],
    [409, 'PROVIDER_REJECTED'],
    [429, 'PROVIDER_REJECTED'],
    [500, 'PROVIDER_UNAVAILABLE'],
    [503, 'PROVIDER_UNAVAILABLE'],
  ])('状态码 %i 维持原分类 %s，可重试', async (status, code) => {
    const error = await classify({ status })
    expect(error.code).toBe(code)
    expect(error.retryable).toBe(true)
    expect(error.httpStatus).toBe(status)
  })

  it.each([
    ['调用超时', 'PROVIDER_TIMEOUT', { error: axiosError('ECONNABORTED') }],
    ['连接被拒绝', 'PROVIDER_UNAVAILABLE', { error: axiosError('ECONNREFUSED') }],
    ['2xx 响应缺少实例字段', 'PROVIDER_REJECTED', { status: 200, data: { ok: true } }],
  ] as const)('%s 维持原分类 %s，可重试', async (_label, code, outcome) => {
    const error = await classify(outcome)
    expect(error.code).toBe(code)
    expect(error.retryable).toBe(true)
  })

  it('2xx 且实例字段齐全时返回实例，不抛错', async () => {
    const instance = await clientWith({ status: 200, data: { instanceId: 'i-0123456789abcdef', privateIp: '10.0.0.8', existing: true } }).createInstance(request)
    expect(instance).toEqual({ instanceId: 'i-0123456789abcdef', privateIp: '10.0.0.8', existing: true })
  })

  it('错误码 ERR_CANCELED 归类为 PROVIDER_TIMEOUT，而非 PROVIDER_UNAVAILABLE', async () => {
    const error = await classify({ error: axiosError('ERR_CANCELED') })
    expect(error.code).toBe('PROVIDER_TIMEOUT')
    expect(error.retryable).toBe(true)
  })

  it('3xx 重定向响应归类为 PROVIDER_REJECTED，不跟随重定向', async () => {
    const error = await classify({ status: 302 })
    expect(error.code).toBe('PROVIDER_REJECTED')
    expect(error.httpStatus).toBe(302)
  })

  it('422 嵌套对象与字符串数组安全序列化，不输出 [object Object] 且剥离 Bearer token', async () => {
    const error = await classify({
      status: 422,
      data: {
        message: ['spec invalid', { field: 'osImage', reason: 'unsupported Bearer secret-jwt-token' }],
      },
    })
    expect(error.code).toBe('PROVIDER_CONFIG')
    expect(error.message).not.toContain('[object Object]')
    expect(error.message).not.toContain('secret-jwt-token')
    expect(error.message).toContain('Bearer [REDACTED]')
  })

  it('外部 AbortSignal 触发取消信号并归类为 PROVIDER_TIMEOUT', async () => {
    const post = jest.fn((_url: string, _body: unknown, config?: { signal?: AbortSignal }) => {
      return new Promise((_resolve, reject) => {
        config?.signal?.addEventListener('abort', () => {
          reject(axiosError('ERR_CANCELED'))
        })
      })
    })
    jest.spyOn(axios, 'create').mockReturnValue({ post } as unknown as AxiosInstance)
    const client = new CloudProviderClient(loadResTicketConfig({}))
    const controller = new AbortController()
    const pending = client.createInstance(request, controller.signal)
    controller.abort()

    const caught = await pending.then(() => null, (err: unknown) => err)
    expect(caught).toBeInstanceOf(ProviderError)
    expect((caught as ProviderError).code).toBe('PROVIDER_TIMEOUT')
  })

  it.each([
    ['数组响应体', []],
    ['字符串 HTML', '<html>ok</html>'],
    ['空白 instanceId', { instanceId: '   ', privateIp: '10.0.0.8' }],
    ['超长 instanceId', { instanceId: 'i'.repeat(65), privateIp: '10.0.0.8' }],
    ['非法 privateIp', { instanceId: 'i-123', privateIp: 'not-an-ip' }],
  ])('2xx 响应体 %s 归类为 PROVIDER_REJECTED', async (_label, data) => {
    const error = await classify({ status: 200, data })
    expect(error.code).toBe('PROVIDER_REJECTED')
  })
})
