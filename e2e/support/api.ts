/**
 * 测试数据准备与状态核对用的 API 客户端（Node 侧直接访问 api 服务，不经过浏览器）。
 * 登录同样走验证码：取 id → 读 Redis 答案 → 提交登录。
 */
import { randomUUID } from 'node:crypto'

import { captchaAnswer } from './redis'

export const API_BASE = (process.env.E2E_API_BASE ?? 'http://api:7001/api').replace(/\/+$/, '')
export const DEMO_PASSWORD = 'Qy123456'

export interface ApiResult<T = any> {
  code: number
  message: string
  data: T
}

async function call<T>(method: string, path: string, body?: unknown, token?: string): Promise<ApiResult<T>> {
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = await response.json().catch(() => ({ code: response.status, message: response.statusText }))
  return { code: json.code ?? response.status, message: String(json.message ?? ''), data: json.data }
}

export class Api {
  private constructor(readonly username: string, private readonly token: string) {}

  static async login(username: string, password: string = DEMO_PASSWORD): Promise<Api> {
    const captcha = await call<{ id: string }>('GET', '/auth/captcha/img')
    const verifyCode = await captchaAnswer(captcha.data.id)
    const result = await call<{ token: string }>('POST', '/auth/login', { username, password, captchaId: captcha.data.id, verifyCode })
    if (result.code !== 200)
      throw new Error(`登录失败 ${username}：${result.code} ${result.message}`)
    return new Api(username, result.data.token)
  }

  get<T = any>(path: string): Promise<ApiResult<T>> {
    return call<T>('GET', path, undefined, this.token)
  }

  post<T = any>(path: string, body: unknown = {}): Promise<ApiResult<T>> {
    return call<T>('POST', path, body, this.token)
  }

  async detail(id: number): Promise<any> {
    const result = await this.get(`/res/tickets/${id}`)
    if (result.code !== 200)
      throw new Error(`读取工单 ${id} 失败：${result.code} ${result.message}`)
    return result.data
  }
}

export function ticketBody(purpose: string, overrides: Record<string, unknown> = {}) {
  return { clientRequestId: randomUUID(), spec: 'small', osImage: 'debian-12', durationDays: 7, purpose, ...overrides }
}

/** 经管理员调用上游“参数配置”接口切换模拟云模式 */
export async function setMockMode(admin: Api, mode: 'success' | 'fail' | 'timeout' | 'flaky' | 'unauthorized' | 'unprocessable'): Promise<void> {
  const list = await admin.get<{ items: any[] }>('/system/param-config?page=1&pageSize=100')
  const row = list.data.items.find(item => item.key === 'res_mock_cloud_mode')
  if (!row)
    throw new Error('参数配置中缺少 res_mock_cloud_mode')
  if (row.value === mode)
    return
  const updated = await admin.post(`/system/param-config/${row.id}`, { name: row.name, key: row.key, value: mode, remark: row.remark ?? undefined })
  if (updated.code !== 200)
    throw new Error(`切换模拟云模式失败：${updated.code} ${updated.message}`)
}

/** 由 API 提交并（可选）同意一张工单，返回工单视图 */
export async function submitTicket(applicant: Api, purpose: string, approver?: Api, overrides: Record<string, unknown> = {}): Promise<any> {
  const submitted = await applicant.post('/res/tickets', ticketBody(purpose, overrides))
  if (submitted.code !== 200)
    throw new Error(`提交失败：${submitted.code} ${submitted.message}`)
  const ticket = submitted.data.ticket
  if (approver) {
    const approved = await approver.post(`/res/tickets/${ticket.id}/approve`, { version: ticket.version })
    if (approved.code !== 200)
      throw new Error(`同意失败：${approved.code} ${approved.message}`)
    return approved.data
  }
  return ticket
}
