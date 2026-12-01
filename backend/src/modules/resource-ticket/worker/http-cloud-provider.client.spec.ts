import { randomBytes } from 'node:crypto'
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http'
import { AddressInfo, Socket } from 'node:net'

import { ResMetricsService } from '../observability/res-metrics.service'
import { loadResTicketConfig, ResTicketConfig } from '../resource-ticket.config'
import { encryptCredential } from '../security/credential-vault'
import { ProviderError, ProviderErrorCode } from './cloud-provider.client'
import { HttpCloudProviderClient } from './http-cloud-provider.client'

const SAMPLE_REQUEST = {
  idempotencyKey: 'ticket-42',
  spec: 'small',
  osImage: 'debian-12',
  ticketId: 42,
}

type RouteHandler = (req: IncomingMessage, res: ServerResponse, body: string) => void

async function startLocalServer(handler: RouteHandler): Promise<{
  url: string
  close: () => Promise<void>
}> {
  const sockets = new Set<Socket>()
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      handler(req, res, Buffer.concat(chunks).toString('utf8'))
    })
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      for (const socket of sockets)
        socket.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

function httpConfig(baseUrl: string, overrides: Partial<ResTicketConfig> & { httpOverrides?: Partial<ResTicketConfig['httpProvider']> } = {}): ResTicketConfig {
  const base = loadResTicketConfig({
    RES_PROVIDER_DRIVER: 'http',
    RES_PROVIDER_BASE_URL: baseUrl,
    RES_PROVIDER_TOKEN: 'plain-test-token-123456',
    RES_PROVIDER_ALLOW_HTTP: 'true',
    RES_PROVIDER_ALLOW_PRIVATE_CIDRS: '127.0.0.0/8',
  })
  const { httpOverrides, ...rest } = overrides
  return {
    ...base,
    ...rest,
    httpProvider: {
      ...base.httpProvider,
      ...httpOverrides,
    },
  }
}

describe('外部 HttpCloudProviderClient（真实本地 HTTP 服务器）', () => {
  const activeServers: { close: () => Promise<void> }[] = []
  const activeClients: HttpCloudProviderClient[] = []

  afterEach(async () => {
    for (const client of activeClients.splice(0))
      client.onModuleDestroy()
    for (const srv of activeServers.splice(0))
      await srv.close()
  })

  function trackClient(client: HttpCloudProviderClient): HttpCloudProviderClient {
    activeClients.push(client)
    return client
  }

  describe('墙钟超时与停机取消（P5-HP1）', () => {
    it('慢字节挂起（Slowloris）200 响应头后在 providerTimeoutMs 内触发 AbortController 断连并归类为 PROVIDER_TIMEOUT', async () => {
      let socketClosed = false
      const timers: NodeJS.Timeout[] = []
      const srv = await startLocalServer((req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.write('{"instanceId":')
        const timer = setInterval(() => {
          if (!res.destroyed)
            res.write(' ')
        }, 30)
        timers.push(timer)
        req.on('close', () => {
          socketClosed = true
          clearInterval(timer)
        })
      })
      activeServers.push(srv)

      const client = trackClient(new HttpCloudProviderClient(httpConfig(srv.url, { providerTimeoutMs: 250 })))
      const startedAt = Date.now()
      const caught = await client.createInstance(SAMPLE_REQUEST).then(() => null, err => err)
      const elapsed = Date.now() - startedAt

      for (const timer of timers)
        clearInterval(timer)

      expect(caught).toBeInstanceOf(ProviderError)
      expect((caught as ProviderError).code).toBe(ProviderErrorCode.TIMEOUT)
      expect((caught as ProviderError).retryable).toBe(true)
      expect(elapsed).toBeGreaterThanOrEqual(200)
      expect(elapsed).toBeLessThan(1500)
      // 给内核 TCP RST 传播留一点时间
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(socketClosed).toBe(true)
    })

    it('外部 AbortSignal 触发取消信号后立即中止底层请求并归类为 PROVIDER_TIMEOUT', async () => {
      const srv = await startLocalServer((_req, _res) => {
        // 故意挂起不答复
      })
      activeServers.push(srv)

      const client = trackClient(new HttpCloudProviderClient(httpConfig(srv.url, { providerTimeoutMs: 5000 })))
      const abortController = new AbortController()
      const pending = client.createInstance(SAMPLE_REQUEST, abortController.signal)
      await new Promise(resolve => setTimeout(resolve, 50))

      const abortAt = Date.now()
      abortController.abort()
      const caught = await pending.then(() => null, err => err)
      const elapsed = Date.now() - abortAt

      expect(caught).toBeInstanceOf(ProviderError)
      expect((caught as ProviderError).code).toBe(ProviderErrorCode.TIMEOUT)
      expect(elapsed).toBeLessThan(1000)
    })
  })

  describe('响应边界、重定向、SSRF 与密文凭据（P5-HP2）', () => {
    it.each([
      ['200 + HTML', 'text/html', '<html><body>error</body></html>'],
      ['200 + 截断 JSON', 'application/json', '{"instanceId":"i-123"'],
      ['200 + JSON 数组', 'application/json', '[{"instanceId":"i-123","privateIp":"10.0.0.1"}]'],
      ['200 + 空白 instanceId', 'application/json', JSON.stringify({ instanceId: '   ', privateIp: '10.0.0.1' })],
      ['200 + 超长(>64) instanceId', 'application/json', JSON.stringify({ instanceId: 'i'.repeat(65), privateIp: '10.0.0.1' })],
      ['200 + 非法 privateIp', 'application/json', JSON.stringify({ instanceId: 'i-123', privateIp: 'invalid-ip' })],
    ])('%s 拒绝并归类为 PROVIDER_REJECTED', async (_label, contentType, payload) => {
      const srv = await startLocalServer((_req, res) => {
        res.writeHead(200, { 'content-type': contentType })
        res.end(payload)
      })
      activeServers.push(srv)

      const client = trackClient(new HttpCloudProviderClient(httpConfig(srv.url)))
      const caught = await client.createInstance(SAMPLE_REQUEST).then(() => null, err => err)
      expect(caught).toBeInstanceOf(ProviderError)
      expect((caught as ProviderError).code).toBe(ProviderErrorCode.REJECTED)
    })

    it('422 返回字符串数组与嵌套对象时安全序列化且不输出 [object Object]，并剥离 Bearer token', async () => {
      const srv = await startLocalServer((_req, res) => {
        res.writeHead(422, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          error: {
            code: 'VALIDATION_FAILED',
            message: [
              'spec invalid',
              { field: 'osImage', hint: 'Authorization Bearer secret-provider-token-999' },
            ],
          },
        }))
      })
      activeServers.push(srv)

      const client = trackClient(new HttpCloudProviderClient(httpConfig(srv.url, {
        httpOverrides: { token: 'secret-provider-token-999' },
      })))
      const caught = await client.createInstance(SAMPLE_REQUEST).then(() => null, err => err)
      expect(caught).toBeInstanceOf(ProviderError)
      const err = caught as ProviderError
      expect(err.code).toBe(ProviderErrorCode.CONFIG)
      expect(err.retryable).toBe(false)
      expect(err.httpStatus).toBe(422)
      expect(err.message).not.toContain('[object Object]')
      expect(err.message).not.toContain('secret-provider-token-999')
      expect(err.message).toContain('VALIDATION_FAILED')
    })

    it('超过 65536 字节响应体被拦截并归类为 PROVIDER_REJECTED', async () => {
      const srv = await startLocalServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          instanceId: 'i-123',
          privateIp: '10.0.0.1',
          padding: 'x'.repeat(70_000),
        }))
      })
      activeServers.push(srv)

      const client = trackClient(new HttpCloudProviderClient(httpConfig(srv.url)))
      const caught = await client.createInstance(SAMPLE_REQUEST).then(() => null, err => err)
      expect(caught).toBeInstanceOf(ProviderError)
      expect((caught as ProviderError).code).toBe(ProviderErrorCode.REJECTED)
    })

    it('302 重定向响应不被跟随（不会访问重定向目标且不转发认证头），归类为 PROVIDER_REJECTED', async () => {
      let redirectTargetHit = false
      const redirectTarget = await startLocalServer((_req, res) => {
        redirectTargetHit = true
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ instanceId: 'i-evil', privateIp: '10.0.0.9' }))
      })
      activeServers.push(redirectTarget)

      const srv = await startLocalServer((_req, res) => {
        res.writeHead(302, { location: `${redirectTarget.url}/steal-token` })
        res.end()
      })
      activeServers.push(srv)

      const client = trackClient(new HttpCloudProviderClient(httpConfig(srv.url)))
      const caught = await client.createInstance(SAMPLE_REQUEST).then(() => null, err => err)

      expect(caught).toBeInstanceOf(ProviderError)
      expect((caught as ProviderError).code).toBe(ProviderErrorCode.REJECTED)
      expect((caught as ProviderError).httpStatus).toBe(302)
      expect(redirectTargetHit).toBe(false)
    })

    it('拦截 SSRF 169.254.169.254：抛出 PROVIDER_CONFIG（不触发重试）且记录 ssrfBlockedTotal 指标', async () => {
      const metrics = new ResMetricsService()
      const cfg = httpConfig('http://169.254.169.254', {
        httpOverrides: { allowPrivateCidrs: ['169.254.0.0/16'] },
      })
      const client = trackClient(new HttpCloudProviderClient(cfg, metrics))
      const caught = await client.createInstance(SAMPLE_REQUEST).then(() => null, err => err)

      expect(caught).toBeInstanceOf(ProviderError)
      expect((caught as ProviderError).code).toBe(ProviderErrorCode.CONFIG)
      expect((caught as ProviderError).retryable).toBe(false)
      expect(metrics.snapshot().ssrfBlockedTotal).toBe(1)
    })

    it('密文凭据 AES-GCM 正确解密并透传 Authorization Bearer 请求头；主密钥撤销时启动 fail-fast', async () => {
      let seenAuth: string | undefined
      let seenBody: unknown
      const srv = await startLocalServer((req, res, body) => {
        seenAuth = req.headers.authorization
        seenBody = JSON.parse(body)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ instanceId: '  i-abc123  ', privateIp: '10.1.2.3', existing: false }))
      })
      activeServers.push(srv)

      const keyB64 = randomBytes(32).toString('base64')
      const encToken = encryptCredential('super-secret-cloud-token', 'k1', new Map([['k1', Buffer.from(keyB64, 'base64')]]))

      const client = trackClient(new HttpCloudProviderClient(httpConfig(srv.url, {
        httpOverrides: {
          token: '',
          tokenEnc: encToken,
          masterKeys: `k1:${keyB64}`,
        },
      })))
      const result = await client.createInstance(SAMPLE_REQUEST)
      expect(result).toEqual({ instanceId: 'i-abc123', privateIp: '10.1.2.3', existing: false })
      expect(seenAuth).toBe('Bearer super-secret-cloud-token')
      expect(seenBody).toEqual(SAMPLE_REQUEST)

      // 撤销 k1 后构造即 fail-fast 抛错且错误文本不泄露密文或明文
      expect(() => new HttpCloudProviderClient(httpConfig(srv.url, {
        httpOverrides: {
          token: '',
          tokenEnc: encToken,
          masterKeys: `k2:${randomBytes(32).toString('base64')}`,
        },
      }))).toThrow('kid=k1 不存在或已撤销')
    })
  })
})
