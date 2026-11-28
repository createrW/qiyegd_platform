/**
 * 验收与演示用的 HTTP 客户端：在 dev 容器内通过服务名访问运行中的 api（默认 http://api:7001/api）。
 * 登录与浏览器一致：取验证码 id → 从 Redis 读取答案 → 提交登录，不绕过任何校验。
 */
import { randomUUID } from 'node:crypto'

import Redis from 'ioredis'

export const API_BASE = (process.env.ACCEPTANCE_API_BASE ?? 'http://api:7001/api').replace(/\/+$/, '')
export const DEMO_PASSWORD = 'Qy123456'
/** 上游初始化数据中的管理员账号 */
export const ADMIN_ACCOUNT = { username: 'admin', password: 'a123456' }

export interface ApiResult<T = any> {
  http: number
  code: number
  message: string
  data: T
}

let captchaRedis: Redis | null = null

function redisForCaptcha(): Redis {
  captchaRedis ??= new Redis({
    host: process.env.QY_REDIS_HOST || 'redis',
    port: Number(process.env.QY_REDIS_PORT || 6379),
    password: process.env.QY_REDIS_PASSWORD,
    db: Number(process.env.ACCEPTANCE_REDIS_DB || 0),
  })
  return captchaRedis
}

export async function closeApiClients(): Promise<void> {
  captchaRedis?.disconnect()
  captchaRedis = null
}

/** timeoutMs 只用于故障注入等需要客户端主动放弃的场景：到时中止请求并以 TimeoutError 拒绝 */
async function call<T>(method: string, path: string, body?: unknown, token?: string, timeoutMs?: number): Promise<ApiResult<T>> {
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  let json: { code?: number, message?: unknown, data?: T } = {}
  try {
    json = text ? JSON.parse(text) : {}
  }
  catch {
    json = { code: response.status, message: text }
  }
  return {
    http: response.status,
    code: json.code ?? response.status,
    message: Array.isArray(json.message) ? json.message.join('；') : String(json.message ?? ''),
    data: json.data as T,
  }
}

export class ApiClient {
  private constructor(readonly username: string, private readonly token: string) {}

  static async login(username: string, password: string = DEMO_PASSWORD): Promise<ApiClient> {
    const captcha = await call<{ id: string }>('GET', '/auth/captcha/img')
    if (!captcha.data?.id)
      throw new Error(`获取验证码失败 ${username}：${captcha.code} ${captcha.message}`)
    const verifyCode = await redisForCaptcha().get(`captcha:img:${captcha.data.id}`)
    const result = await call<{ token: string }>('POST', '/auth/login', { username, password, captchaId: captcha.data.id, verifyCode })
    if (result.code !== 200)
      throw new Error(`登录失败 ${username}：${result.code} ${result.message}`)
    return new ApiClient(username, result.data.token)
  }

  /** 跨进程复用会话（Redis 故障期间无法登录）：用之前登录得到的令牌重建客户端 */
  static fromToken(username: string, token: string): ApiClient {
    return new ApiClient(username, token)
  }

  /** 供跨进程保存会话；调用方负责不把令牌写入日志或报告 */
  sessionToken(): string {
    return this.token
  }

  request<T = any>(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<ApiResult<T>> {
    return call<T>(method, path, body, this.token, timeoutMs)
  }

  get<T = any>(path: string, timeoutMs?: number): Promise<ApiResult<T>> {
    return this.request<T>('GET', path, undefined, timeoutMs)
  }

  post<T = any>(path: string, body?: unknown, timeoutMs?: number): Promise<ApiResult<T>> {
    return this.request<T>('POST', path, body ?? {}, timeoutMs)
  }

  put<T = any>(path: string, body?: unknown): Promise<ApiResult<T>> {
    return this.request<T>('PUT', path, body ?? {})
  }

  /** 下载类接口（导出 CSV）：返回原始文本与内容类型 */
  async download(path: string): Promise<{ http: number, contentType: string, text: string }> {
    const response = await fetch(`${API_BASE}${path}`, { headers: { authorization: `Bearer ${this.token}` } })
    return { http: response.status, contentType: response.headers.get('content-type') ?? '', text: await response.text() }
  }
}

export function ticketBody(purpose = '验收：订单服务联调环境', overrides: Record<string, unknown> = {}) {
  return { clientRequestId: randomUUID(), spec: 'small', osImage: 'debian-12', durationDays: 7, purpose, ...overrides }
}

export const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** 轮询工单详情直到满足条件；超时抛错并附上最后一次状态 */
export async function waitForTicket(
  client: ApiClient,
  id: number,
  done: string[] | ((detail: any) => boolean),
  timeoutMs = 30_000,
  intervalMs = 1000,
): Promise<any> {
  const startedAt = Date.now()
  const matches = typeof done === 'function' ? done : (detail: any) => done.includes(detail.ticket.status)
  let last: any = null
  while (Date.now() - startedAt < timeoutMs) {
    const result = await client.get(`/res/tickets/${id}`)
    if (result.code === 200) {
      last = result.data
      if (matches(last))
        return last
    }
    await sleep(intervalMs)
  }
  throw new Error(`等待工单 ${id} 超时（${timeoutMs}ms），最后状态：${last?.ticket?.status ?? '未知'}`)
}

/** 解析导出的 CSV（全部单元格带引号、CRLF、首行表头），返回数据行 */
export function parseCsvRows(text: string): string[][] {
  const body = text.replace(/^\uFEFF/, '')
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let i = 0; i < body.length; i++) {
    const char = body[i]
    if (quoted) {
      if (char === '"' && body[i + 1] === '"') {
        cell += '"'
        i++
      }
      else if (char === '"') {
        quoted = false
      }
      else {
        cell += char
      }
    }
    else if (char === '"') {
      quoted = true
    }
    else if (char === ',') {
      row.push(cell)
      cell = ''
    }
    else if (char === '\r' && body[i + 1] === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
      i++
    }
    else {
      cell += char
    }
  }
  if (cell || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  return rows.slice(1)
}
