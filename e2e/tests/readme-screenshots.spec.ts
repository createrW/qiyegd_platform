/**
 * 生成 README 展示用的界面截图。它不是回归用例：`scripts/devenv.sh e2e` 只运行 ticket-flow.spec.ts，不会执行本文件。
 *
 * 前置：先运行 `scripts/devenv.sh demo --reset`，生成待审批、已撤回、已驳回、已开通、开通失败各一张演示工单。
 * 运行（在隔离环境的 e2e 容器内）：
 *   DOCKER_CONTEXT=colima-qiyegd docker compose --profile e2e run --rm -T e2e \
 *     npx playwright test tests/readme-screenshots.spec.ts --project=chromium
 * 输出：docs/assets/readme/*.png。2 倍像素密度，只截页面内容区，不含上游模板的侧栏、顶栏与多页签栏。
 */
import { mkdirSync } from 'node:fs'
import path from 'node:path'

import { type Browser, type BrowserContext, expect, type Locator, type Page, test } from '@playwright/test'

import { Api } from '../support/api'
import { closeRedis } from '../support/redis'
import { buttonName, fillTicketForm, loginUI, modal, openPage } from '../support/ui'

const OUTPUT_DIR = process.env.README_SHOT_DIR ?? path.resolve(__dirname, '../../docs/assets/readme')
/** 截图四周留出的页面底色边距（CSS 像素） */
const MARGIN = 12
const contexts: BrowserContext[] = []

/** 列表页的视口宽度要容得下表格的全部列（表格最小宽度 1800），否则靠右的列会被固定的操作列挡住；
 * 详情页用高视口，避免内容区内部滚动把时间线截断 */
const LIST_VIEWPORT = { width: 2320, height: 950 }
const DETAIL_VIEWPORT = { width: 1440, height: 2300 }
/** 列数少的列表页用常规视口，截图在 README 里的缩放比例与详情页一致 */
const PAGE_VIEWPORT = { width: 1440, height: 900 }

async function signedIn(browser: Browser, username: string, viewport: { width: number, height: number }): Promise<Page> {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2 })
  // vite 开发态注入的 Vue DevTools 悬浮按钮不属于产品界面
  await context.addInitScript(() => {
    const style = document.createElement('style')
    style.textContent = '#__vue-devtools-container__ { display: none !important; }'
    document.addEventListener('DOMContentLoaded', () => document.head.append(style))
  })
  contexts.push(context)
  const page = await context.newPage()
  await loginUI(page, username)
  return page
}

/** 等加载遮罩与路由过渡结束，并把鼠标移开，避免截到发灰、半透明或悬停态的画面 */
async function settle(page: Page): Promise<void> {
  await page.locator('.ant-spin-blur').first().waitFor({ state: 'detached', timeout: 5_000 }).catch(() => undefined)
  await page.waitForFunction(() => !document.querySelector('[class*="-enter-active"], [class*="-leave-active"]'), undefined, { timeout: 5_000 }).catch(() => undefined)
  await page.mouse.move(0, 0)
}

/** 截取从 first 顶部到 last 底部的连续区域；margin 是四周留出的页面底色边距 */
async function shot(page: Page, name: string, first: Locator, last: Locator = first, margin = MARGIN): Promise<void> {
  mkdirSync(OUTPUT_DIR, { recursive: true })
  await settle(page)
  const top = await first.boundingBox()
  const bottom = await last.boundingBox()
  if (!top || !bottom)
    throw new Error(`截图 ${name} 的目标元素不可见`)
  const x = Math.min(top.x, bottom.x) - margin
  const right = Math.max(top.x + top.width, bottom.x + bottom.width) + margin
  await page.screenshot({
    path: path.join(OUTPUT_DIR, `${name}.png`),
    clip: { x, y: top.y - margin, width: right - x, height: bottom.y + bottom.height - top.y + margin * 2 },
    animations: 'disabled',
  })
}

/** 详情页的三块：头部卡片、执行轮次卡片、事件时间线卡片（中间的申请 / 实例 / 审批信息是一个栅格行） */
function detailCards(page: Page) {
  const cards = page.locator('.ticket-detail > .ant-card')
  return { header: cards.nth(0), executions: cards.nth(1), timeline: cards.nth(2) }
}

test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map(context => context.close()))
})

test.afterAll(() => {
  closeRedis()
})

test('README 截图：追踪、详情与时间线、审批队列、我的申请、失败重试与申请表单', async ({ browser }) => {
  const auditorApi = await Api.login('auditor')
  const tickets: any[] = (await auditorApi.get('/res/tickets?page=1&pageSize=50')).data.items
  const byStatus = (status: string) => tickets.find(ticket => ticket.status === status)
  const provisioned = byStatus('PROVISIONED')
  const failed = byStatus('PROVISION_FAILED')
  expect(provisioned && failed, '需要先运行 scripts/devenv.sh demo --reset 生成演示工单').toBeTruthy()

  // 审计员：工单追踪（全部范围）
  const auditorList = await signedIn(browser, 'auditor', LIST_VIEWPORT)
  await openPage(auditorList, '/resource-ticket/track')
  await expect(auditorList.locator('tr.ant-table-row')).toHaveCount(tickets.length)
  await expect(auditorList.getByTestId('worker-status')).toBeVisible()
  await shot(auditorList, 'track-audit', auditorList.locator('.track-tabs'))

  // 审计员：已开通工单的详情（状态、申请与实例信息、审批记录、执行轮次）
  const auditorDetail = await signedIn(browser, 'auditor', DETAIL_VIEWPORT)
  await openPage(auditorDetail, `/resource-ticket/detail?id=${provisioned.id}`)
  await expect(auditorDetail.getByTestId('ticket-status')).toHaveText('Provisioned')
  await expect(auditorDetail.locator('.ant-timeline-item').first()).toBeVisible()
  const provisionedCards = detailCards(auditorDetail)
  await shot(auditorDetail, 'detail-provisioned', provisionedCards.header, provisionedCards.executions)
  await shot(auditorDetail, 'timeline-provisioned', provisionedCards.timeline)

  // 部门主管（演示数据里待审批的工单由 A 部门的 a_emp1 提交）：审批队列
  const manager = await signedIn(browser, 'a_mgr', PAGE_VIEWPORT)
  await openPage(manager, '/resource-ticket/approval')
  await expect(manager.locator('tr.ant-table-row')).toHaveCount(1)
  await shot(manager, 'approval-queue', manager.getByTestId('approval-table-region'))

  // 员工：我的申请（a_emp1 名下有待审批与已撤回各一张）
  const employee = await signedIn(browser, 'a_emp1', PAGE_VIEWPORT)
  await openPage(employee, '/resource-ticket/my')
  await expect(employee.locator('tr.ant-table-row')).toHaveCount(2)
  await shot(employee, 'my-tickets', employee.getByTestId('my-table-region'))

  // 申请人（演示数据里开通失败的工单属于 a_emp2）：失败原因、重试入口与完整的事件时间线
  const applicant = await signedIn(browser, 'a_emp2', DETAIL_VIEWPORT)
  await openPage(applicant, `/resource-ticket/detail?id=${failed.id}`)
  await expect(applicant.getByTestId('ticket-status')).toHaveText('Provisioning Failed')
  await expect(applicant.locator('.ant-timeline-item').first()).toBeVisible()
  const failedCards = detailCards(applicant)
  await shot(applicant, 'detail-failed-retry', failedCards.header, failedCards.executions)
  await shot(applicant, 'detail-timeline', failedCards.timeline)

  // 申请人：新建申请表单
  await openPage(applicant, '/resource-ticket/my')
  await applicant.getByTestId('new-ticket').click()
  const dialog = modal(applicant, 'New Request')
  await fillTicketForm(applicant, dialog, { spec: '4 vCPU / 8 GiB', osImage: 'Ubuntu 24.04', days: 14, purpose: 'Staging VM for order service & payment webhook integration' })
  await expect(dialog.getByRole('button', { name: buttonName('Submit') })).toBeVisible()
  // 弹窗四周是半透明遮罩，留边会露出被遮住的页面内容；弹窗是圆角，贴边截取四个角也会露出遮罩，所以向内收 8 像素
  const dialogBody = dialog.locator('.ant-modal-content')
  await shot(applicant, 'ticket-form', dialogBody, dialogBody, -8)
})
