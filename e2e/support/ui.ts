/**
 * 页面操作辅助：UI 登录（拦截验证码接口取 id，读 Redis 答案）、ant-design-vue 组件交互、证据截图与页面/接口一致性核对。
 */
import { mkdirSync } from 'node:fs'
import path from 'node:path'

import { expect, type Locator, type Page } from '@playwright/test'

import { type Api, DEMO_PASSWORD } from './api'
import { captchaAnswer } from './redis'

export const EVIDENCE_DIR = process.env.E2E_EVIDENCE_DIR ?? path.resolve(__dirname, '../test-results/evidence')

export const STATUS_LABELS: Record<string, string> = {
  PENDING_APPROVAL: 'Pending Approval',
  REJECTED: 'Rejected',
  WITHDRAWN: 'Withdrawn',
  PROVISIONING: 'Provisioning',
  PROVISIONED: 'Provisioned',
  PROVISION_FAILED: 'Provisioning Failed',
}

/** antd 会在两个汉字的按钮文字中间插入空格，按钮名用宽松匹配 */
export function buttonName(text: string): RegExp {
  return new RegExp(`^\\s*${[...text].join('\\s*')}\\s*$`)
}

export async function loginUI(page: Page, username: string, password: string = DEMO_PASSWORD): Promise<void> {
  // vite dev 首次加载需按需编译大量模块，放宽等待时间
  const captchaResponse = page.waitForResponse(response => response.url().includes('/auth/captcha/img') && response.ok(), { timeout: 90_000 })
  await page.goto('/#/login')
  const captcha = await (await captchaResponse).json()
  const answer = await captchaAnswer(captcha.data.id)
  await page.getByPlaceholder('admin').fill(username)
  await page.getByPlaceholder('a123456').fill(password)
  await page.getByPlaceholder('Verification code').fill(answer)
  await page.getByRole('button', { name: buttonName('Sign In') }).click()
  // 布局与首页是懒加载的路由组件，要等它们经 vite dev 加载完，地址才会离开登录页；每个用例又都是没有缓存的新浏览器上下文。
  // 宿主机负载高时这一步出现过 30 秒没完成的情况（当时登录接口 3 秒内就已返回），所以与上面的首次加载用同一档等待
  await page.waitForURL(url => !url.hash.startsWith('#/login'), { timeout: 90_000 })
}

export async function openPage(page: Page, hashPath: string): Promise<void> {
  await page.goto(`/#${hashPath}`)
  await page.waitForLoadState('networkidle').catch(() => undefined)
}

export async function screenshot(page: Page, name: string): Promise<void> {
  mkdirSync(EVIDENCE_DIR, { recursive: true })
  // 等表格加载遮罩消失、路由切换过渡（*-enter-active / *-leave-active）结束，避免证据截图发灰或半透明
  await page.locator('.ant-spin-blur').first().waitFor({ state: 'detached', timeout: 5_000 }).catch(() => undefined)
  await page.waitForFunction(() => !document.querySelector('[class*="-enter-active"], [class*="-leave-active"]'), undefined, { timeout: 5_000 }).catch(() => undefined)
  await page.screenshot({ path: path.join(EVIDENCE_DIR, `${name}.png`), fullPage: true })
}

/** 当前可见的弹窗（按标题文字定位） */
export function modal(page: Page, title: string | RegExp): Locator {
  return page.locator('.ant-modal-wrap:visible .ant-modal').filter({ has: page.locator('.ant-modal-title', { hasText: title }) })
}

export function formItem(scope: Locator, label: string): Locator {
  return scope.locator('.ant-form-item').filter({ has: scope.page().locator('label', { hasText: label }) })
}

export async function chooseOption(page: Page, scope: Locator, label: string, option: string): Promise<void> {
  await formItem(scope, label).locator('.ant-select-selector').click()
  await page.locator('.ant-select-dropdown:visible .ant-select-item-option', { hasText: option }).first().click()
}

export async function fillTicketForm(page: Page, dialog: Locator, content: { spec: string, osImage: string, days: number, purpose: string }): Promise<void> {
  await chooseOption(page, dialog, 'Instance Size', content.spec)
  await chooseOption(page, dialog, 'OS Image', content.osImage)
  await formItem(dialog, 'Duration').locator('input').fill(String(content.days))
  await formItem(dialog, 'Purpose').locator('textarea').fill(content.purpose)
}

/** 表格中某张工单所在的行 */
export function ticketRow(page: Page, id: number): Locator {
  return page.locator('tr.ant-table-row').filter({ has: page.getByTestId(`ticket-link-${id}`) })
}

/**
 * 页面与接口一致：在两次接口读取之间状态未变化时，页面上的状态标签与时间线条目数必须与接口一致。
 * 详情页按 2 秒轮询，允许短暂滞后，因此用 expect.poll 重试。
 */
export async function expectDetailMatchesApi(page: Page, api: Api, id: number): Promise<any> {
  let snapshot: any
  await expect.poll(async () => {
    const before = await api.detail(id)
    const uiStatus = (await page.getByTestId('ticket-status').innerText()).trim()
    const uiEvents = await page.locator('.ant-timeline-item').count()
    const after = await api.detail(id)
    const signature = (detail: any) => `${detail.ticket.status}:${detail.events.length}`
    if (signature(before) !== signature(after))
      return 'changing'
    snapshot = after
    return uiStatus === STATUS_LABELS[after.ticket.status] && uiEvents === after.events.length
      ? 'match'
      : `mismatch ui=${uiStatus}/${uiEvents} api=${after.ticket.status}/${after.events.length}`
  }, { timeout: 20_000, intervals: [500, 1000] }).toBe('match')
  return snapshot
}
