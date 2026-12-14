/**
 * 浏览器 E2E（U14）：全链路、刷新一致性、导出、越权页面、失败重试与重复点击。
 * 每个用例使用新建工单；切换模拟云模式的用例结束时复位为 success。
 */
import { readFileSync } from 'node:fs'

import { type Browser, type BrowserContext, expect, type Locator, type Page, test } from '@playwright/test'

import { Api, setMockMode, submitTicket } from '../support/api'
import { parseCsvRows } from '../support/csv'
import { closeRedis, pauseProvisionQueue, resumeProvisionQueue } from '../support/redis'
import { buttonName, expectDetailMatchesApi, fillTicketForm, formItem, loginUI, modal, openPage, screenshot, ticketRow } from '../support/ui'

// 用例彼此独立（各自新建工单），由 playwright.config 的 workers: 1 保证按顺序逐个执行；
// 不使用 serial 模式，否则一个用例失败会让其后的用例全部跳过，跨浏览器运行时看不到完整的失败清单

let admin: Api
let aEmp1: Api
let aMgr: Api
let bEmp1: Api

/** 用例里手动创建的浏览器上下文：不会随用例结束自动关闭，由 afterEach 统一关闭 */
const openContexts: BrowserContext[] = []

async function signedIn(browser: Browser, username: string, password?: string): Promise<Page> {
  const context = await browser.newContext()
  openContexts.push(context)
  const page = await context.newPage()
  await loginUI(page, username, password)
  return page
}

/** 审批页每页条数（界面默认值） */
const APPROVAL_PAGE_SIZE = 10

/** 审批队列里全部工单的编号，顺序与界面一致（计划 003 KTD7：等得最久的在前） */
async function approvalQueueIds(manager: Api): Promise<number[]> {
  const ids: number[] = []
  for (let pageNo = 1; ; pageNo++) {
    const result = await manager.get(`/res/tickets/approvals?page=${pageNo}&pageSize=100`)
    ids.push(...result.data.items.map((item: any) => item.id))
    if (pageNo >= result.data.meta.totalPages)
      return ids
  }
}

/** 用分页的“跳至”打开审批队列的第 uiPage 页 */
async function jumpToApprovalPage(page: Page, uiPage: number): Promise<void> {
  if (uiPage <= 1)
    return
  const loaded = page.waitForResponse(response => new RegExp(`/res/tickets/approvals\\?(.*&)?page=${uiPage}(&|$)`).test(response.url()) && response.request().method() === 'GET')
  const jumper = page.locator('.ant-pagination-options-quick-jumper input')
  await jumper.fill(String(uiPage))
  await jumper.press('Enter')
  await loaded
}

/**
 * 审批队列按等待时长排序后，新提交的单排在最后；运行栈里积累的待审批单可能把它挤出第一页。
 * 经接口找出它在队列中的位置，再打开所在的页。
 */
async function showApprovalRow(page: Page, manager: Api, id: number): Promise<void> {
  const index = (await approvalQueueIds(manager)).indexOf(id)
  expect(index, `工单 #${id} 应在审批队列中`).toBeGreaterThanOrEqual(0)
  await jumpToApprovalPage(page, Math.floor(index / APPROVAL_PAGE_SIZE) + 1)
  await expect(ticketRow(page, id)).toBeVisible()
}

/** 经接口等到工单的第 round 轮开通失败（fail 模式下每轮 3 次尝试、退避 3s + 9s，约 12 秒） */
async function waitForRoundFailed(api: Api, id: number, round: number): Promise<any> {
  let detail: any
  await expect.poll(async () => {
    detail = await api.detail(id)
    return `${detail.ticket.status}:${detail.ticket.currentRound}`
  }, { timeout: 45_000, intervals: [1000] }).toBe(`PROVISION_FAILED:${round}`)
  return detail
}

/** 等待列表接口返回后再做“不包含”断言，避免数据未加载造成误判 */
async function openListAndWait(page: Page, hashPath: string, apiPattern: RegExp): Promise<void> {
  const loaded = page.waitForResponse(response => apiPattern.test(response.url()) && response.request().method() === 'GET')
  await openPage(page, hashPath)
  await loaded
  await expect(page.locator('.ant-table-tbody')).toBeVisible()
}

// 不关闭的话，上下文会在同一个浏览器进程里逐个累积（每个都加载着完整的应用），整轮运行的内存持续上涨；
// WebKit 下曾因此耗尽隔离环境的内存，导致 mysql 容器被 OOM 终止
test.afterEach(async () => {
  await Promise.all(openContexts.splice(0).map(context => context.close()))
})

test.beforeAll(async () => {
  ;[admin, aEmp1, aMgr, bEmp1] = await Promise.all([
    Api.login('admin', 'a123456'),
    Api.login('a_emp1'),
    Api.login('a_mgr'),
    Api.login('b_emp1'),
  ])
  await setMockMode(admin, 'success')
  // 上一轮运行如果在暂停开通队列之后被中断，暂停状态会留在 Redis 里，让所有等待“已开通”的用例超时。
  // 每轮开始与结束都恢复一次（幂等）
  await resumeProvisionQueue()
})

test.afterAll(async () => {
  // 三步互不依赖：前一步失败（比如 Redis 一时不可达）也要把后面的做完
  try {
    await resumeProvisionQueue()
  }
  finally {
    try {
      await setMockMode(admin, 'success')
    }
    finally {
      closeRedis()
    }
  }
})

test('AE13：员工表单提交 → 主管在审批队列同意 → 详情页自动推进到“已开通”并显示实例信息', async ({ browser }) => {
  const purpose = `E2E 全链路：联调环境 ${Date.now()}`
  const employee = await signedIn(browser, 'a_emp1')
  await openPage(employee, '/resource-ticket/my')
  await employee.getByTestId('new-ticket').click()
  const dialog = modal(employee, 'New Request')
  await fillTicketForm(employee, dialog, { spec: '4 vCPU / 8 GiB', osImage: 'Ubuntu 24.04', days: 14, purpose })
  const submitResponse = employee.waitForResponse(response => /\/res\/tickets$/.test(response.url()) && response.request().method() === 'POST')
  await dialog.getByRole('button', { name: buttonName('Submit') }).click()
  const id: number = (await (await submitResponse).json()).data.ticket.id
  await expect(employee.locator('.ant-message')).toContainText('submitted')
  await expect(ticketRow(employee, id)).toContainText('Pending Approval')
  await screenshot(employee, 'ae13-01-employee-submitted')

  await employee.getByTestId(`ticket-link-${id}`).click()
  await expect(employee.getByTestId('ticket-status')).toHaveText('Pending Approval')

  const manager = await signedIn(browser, 'a_mgr')
  await openListAndWait(manager, '/resource-ticket/approval', /\/res\/tickets\/approvals/)
  await showApprovalRow(manager, aMgr, id)
  const row = ticketRow(manager, id)
  await expect(row).toContainText(purpose)
  await expect(row).toContainText('张三')
  await screenshot(manager, 'ae13-02-manager-approval-queue')
  await row.getByRole('button', { name: buttonName('Approve') }).click()
  await modal(manager, /Approve Request/).getByRole('button', { name: buttonName('Approve') }).click()
  await expect(manager.locator('.ant-message')).toContainText('Approved')

  // 员工详情页不需手动刷新：待审批 10 秒轮询，开通中 2 秒轮询
  await expect(employee.getByTestId('ticket-status')).toHaveText('Provisioned', { timeout: 45_000 })
  await expect(employee.getByTestId('instance-id')).toHaveText(/^i-[0-9a-f]{16}$/)
  await expect(employee.locator('.ant-timeline')).toContainText('Instance Provisioned')
  await screenshot(employee, 'ae13-03-employee-detail-provisioned')
  await expectDetailMatchesApi(employee, aEmp1, id)
})

test('AE8（刷新）：开通进行中刷新详情页，状态与时间线和接口一致；终态后刷新仍一致', async ({ browser }) => {
  const page = await signedIn(browser, 'a_emp1')
  // 切换模式与暂停队列都放在 try 里：哪一步失败，finally 都会把模式与队列复位
  try {
    // timeout 模式：第 1 次尝试 5 秒超时，退避 3 秒后第 2 次以同一幂等键拿到实例，开通过程约 8 秒
    await setMockMode(admin, 'timeout')
    // 各引擎在 vite dev 下刷新页面的耗时差别很大（Firefox、WebKit 可超过 8 秒），靠时序赶不上“开通中”的窗口。
    // 因此审批前先全局暂停开通队列：任务停在暂停列表，工单稳定保持开通中；刷新比对完成后再恢复队列
    await pauseProvisionQueue()
    const ticket = await submitTicket(aEmp1, `E2E 刷新一致性 ${Date.now()}`, aMgr)
    await openPage(page, `/resource-ticket/detail?id=${ticket.id}`)
    await expect(page.getByTestId('ticket-status')).toHaveText('Provisioning')
    await page.reload()
    const during = await expectDetailMatchesApi(page, aEmp1, ticket.id)
    expect(during.ticket.status).toBe('PROVISIONING')
    await screenshot(page, 'ae8-01-refresh-during-provisioning')

    await resumeProvisionQueue()
    await expect(page.getByTestId('ticket-status')).toHaveText('Provisioned', { timeout: 45_000 })
    await page.reload()
    const after = await expectDetailMatchesApi(page, aEmp1, ticket.id)
    expect(after.ticket.status).toBe('PROVISIONED')
    expect(after.executions[0].attempts.map((attempt: any) => [attempt.status, attempt.errorCode])).toEqual([
      ['FAILED', 'PROVIDER_TIMEOUT'],
      ['SUCCEEDED', null],
    ])
    await screenshot(page, 'ae8-02-refresh-after-provisioned')
  }
  finally {
    try {
      await resumeProvisionQueue()
    }
    finally {
      await setMockMode(admin, 'success')
    }
  }
})

test('主管在追踪页导出 CSV 成功下载，文件内容只含本部门工单', async ({ browser }) => {
  const page = await signedIn(browser, 'a_mgr')
  await openListAndWait(page, '/resource-ticket/track', /\/res\/tickets\?/)
  await expect(page.locator('.ant-table-row').first()).toBeVisible()
  const downloading = page.waitForEvent('download')
  await page.getByTestId('export-csv').click()
  const download = await downloading
  expect(download.suggestedFilename()).toMatch(/^resource-tickets-\d{8}-\d{6}\.csv$/)
  const text = readFileSync((await download.path())!, 'utf8')
  expect(text.charCodeAt(0)).toBe(0xFEFF)
  const rows = parseCsvRows(text)
  expect(rows.length).toBeGreaterThan(0)
  expect(new Set(rows.map(row => row[2]))).toEqual(new Set(['研发一部（A）']))
  await expect(page.locator('.ant-message')).toContainText('CSV export completed')
  await screenshot(page, 'export-01-manager-track-export')
})

test('AE1：A 主管的审批队列与追踪页看不到 B 部门工单，直接访问 B 工单详情显示“工单不存在或无权访问”', async ({ browser }) => {
  const bTicket = await submitTicket(bEmp1, `E2E 越权：B 部门工单 ${Date.now()}`)
  const page = await signedIn(browser, 'a_mgr')

  await openListAndWait(page, '/resource-ticket/approval', /\/res\/tickets\/approvals/)
  // 审批队列按等待时长排序（计划 003 KTD7），若 B 部门的新单被错误放进来也会排在最后：先经接口确认整个队列都没有它，
  // 再打开最后一页（最新的单所在页）确认界面上也没有
  const queue = await approvalQueueIds(aMgr)
  expect(queue).not.toContain(bTicket.id)
  await jumpToApprovalPage(page, Math.max(1, Math.ceil(queue.length / APPROVAL_PAGE_SIZE)))
  await expect(page.getByTestId(`ticket-link-${bTicket.id}`)).toHaveCount(0)

  await openListAndWait(page, '/resource-ticket/track', /\/res\/tickets\?/)
  await expect(page.locator('.ant-table-row').first()).toBeVisible()
  await expect(page.getByTestId(`ticket-link-${bTicket.id}`)).toHaveCount(0)

  await openPage(page, `/resource-ticket/detail?id=${bTicket.id}`)
  await expect(page.getByTestId('ticket-not-found')).toContainText('Ticket Not Found or Access Denied')
  await screenshot(page, 'ae1-01-cross-dept-detail-not-found')
})

test('AE6：模拟云失败后详情页显示失败原因与重试按钮；切回 success 点击重试，最终“已开通”', async ({ browser }) => {
  const page = await signedIn(browser, 'a_emp1')
  await setMockMode(admin, 'fail')
  try {
    const ticket = await submitTicket(aEmp1, `E2E 失败重试 ${Date.now()}`, aMgr)
    await openPage(page, `/resource-ticket/detail?id=${ticket.id}`)
    await expect(page.getByTestId('ticket-status')).toHaveText('Provisioning Failed', { timeout: 45_000 })
    await expect(page.getByTestId('failure-reason')).toContainText('PROVIDER_UNAVAILABLE')
    await expect(page.getByTestId('action-retry')).toBeVisible()
    await screenshot(page, 'ae6-01-failed-reason-and-retry')

    await setMockMode(admin, 'success')
    await page.getByTestId('action-retry').click()
    await page.locator('.ant-modal-confirm').getByRole('button', { name: 'Confirm Retry' }).click()
    await expect(page.getByTestId('ticket-status')).toHaveText('Provisioned', { timeout: 45_000 })
    await expect(page.locator('.ant-timeline')).toContainText('Round Failed')
    await expect(page.locator('.ant-timeline')).toContainText('Retry Requested')
    await expect(page.getByTestId('action-retry')).toHaveCount(0)
    await screenshot(page, 'ae6-02-retried-and-provisioned')
  }
  finally {
    await setMockMode(admin, 'success')
  }
})

test('计划 003 U7（AE3 / AE4）：轮次用尽后申请人“复制再申请”并提交成功；管理员在详情页填写原因重置轮次后出现“重试开通”', async ({ browser }) => {
  await setMockMode(admin, 'fail')
  try {
    // 用接口把 3 轮都耗尽：每轮失败后由申请人重试，第 3 轮失败后轮次用尽
    const ticket = await submitTicket(aEmp1, `E2E 轮次用尽 ${Date.now()}`, aMgr)
    for (const round of [1, 2]) {
      await waitForRoundFailed(aEmp1, ticket.id, round)
      expect((await aEmp1.post(`/res/tickets/${ticket.id}/retry`, { expectedRound: round })).code).toBe(200)
    }
    await waitForRoundFailed(aEmp1, ticket.id, 3)
    await setMockMode(admin, 'success')

    // 申请人：没有重试与重置入口，失败说明指向“复制再申请”；复制以原内容预填，提交出一张新工单
    const employee = await signedIn(browser, 'a_emp1')
    await openPage(employee, `/resource-ticket/detail?id=${ticket.id}`)
    await expect(employee.getByTestId('ticket-status')).toHaveText('Provisioning Failed')
    await expect(employee.getByTestId('failure-reason')).toContainText('use "Duplicate as New" if you still need this VM')
    await expect(employee.getByTestId('action-retry')).toHaveCount(0)
    await expect(employee.getByTestId('action-reset_rounds')).toHaveCount(0)
    await employee.getByTestId('action-copy').click()
    const copyDialog = modal(employee, `Duplicate as New (from #${ticket.id})`)
    await expect(formItem(copyDialog, 'Purpose').locator('textarea')).toHaveValue(ticket.purpose)
    const submitted = employee.waitForResponse(response => /\/res\/tickets$/.test(response.url()) && response.request().method() === 'POST')
    await copyDialog.getByRole('button', { name: buttonName('Submit') }).click()
    const created = await (await submitted).json()
    expect(created.code).toBe(200)
    expect(created.data.ticket.id).not.toBe(ticket.id)
    expect(created.data.ticket).toMatchObject({ status: 'PENDING_APPROVAL', purpose: ticket.purpose })
    await screenshot(employee, 'u7-01-copy-after-rounds-exhausted')

    // 管理员：失败说明指向“重置轮次”；原因为空时沿用表单的校验提示，填写后重置，随后出现重试入口
    const adminPage = await signedIn(browser, 'admin', 'a123456')
    await openPage(adminPage, `/resource-ticket/detail?id=${ticket.id}`)
    await expect(adminPage.getByTestId('failure-reason')).toContainText('click "Reset Rounds" with a reason')
    await adminPage.getByTestId('action-reset_rounds').click()
    const resetDialog = modal(adminPage, 'Reset Rounds')
    const reason = formItem(resetDialog, 'Reset Reason')
    await expect(reason.locator('label')).toBeVisible()
    await resetDialog.getByRole('button', { name: 'Confirm Reset' }).click()
    await expect(reason).toContainText('Please provide a reset reason')
    await reason.locator('textarea').fill('E2E：确认容量恢复后重置轮次')
    await resetDialog.getByRole('button', { name: 'Confirm Reset' }).click()
    await expect(adminPage.getByTestId('action-retry')).toBeVisible()
    await expect(adminPage.getByTestId('action-reset_rounds')).toHaveCount(0)
    await expect(adminPage.locator('.ant-timeline')).toContainText('E2E：确认容量恢复后重置轮次')
    await screenshot(adminPage, 'u7-02-admin-reset-rounds')
    expect((await aEmp1.detail(ticket.id)).ticket).toMatchObject({ status: 'PROVISION_FAILED', roundLimit: 6, allowedActions: ['RETRY'] })
  }
  finally {
    await setMockMode(admin, 'success')
  }
})

test('计划 003 U8（AE5）：申请 2 天的工单开通后列表显示“即将到期”，申请 30 天的显示“剩余 30 天”且无标签；详情页显示到期时间', async ({ browser }) => {
  const short = await submitTicket(aEmp1, `E2E 到期 2 天 ${Date.now()}`, aMgr, { durationDays: 2 })
  const long = await submitTicket(aEmp1, `E2E 到期 30 天 ${Date.now()}`, aMgr, { durationDays: 30 })
  for (const ticket of [short, long])
    await expect.poll(async () => (await aEmp1.detail(ticket.id)).ticket.status, { timeout: 45_000 }).toBe('PROVISIONED')

  const page = await signedIn(browser, 'a_emp1')
  await openListAndWait(page, '/resource-ticket/my', /\/res\/tickets\/mine/)
  const shortCell = page.getByTestId(`expiry-${short.id}`)
  const longCell = page.getByTestId(`expiry-${long.id}`)
  await expect(shortCell.locator('.ant-tag')).toHaveText('Expiring Soon')
  await expect(shortCell).toContainText('2d left')
  await expect(longCell).toHaveText('30d left')
  await expect(longCell.locator('.ant-tag')).toHaveCount(0)
  // 鼠标悬停显示到期的具体时间
  await shortCell.hover()
  await expect(page.locator('.ant-tooltip:visible')).toContainText('Expires at:')
  await screenshot(page, 'u8-01-my-list-expiry')

  await openPage(page, `/resource-ticket/detail?id=${long.id}`)
  await expect(page.getByTestId('ticket-status')).toHaveText('Provisioned')
  await expect(page.getByTestId('expires-at')).toContainText('30d left')
  await expect(page.getByTestId('expires-at')).toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \(30d left\)$/)
  await screenshot(page, 'u8-02-detail-expires-at')
})

test('计划 003 U9（AE6）：先后提交 A、B，审批队列里 A 排在 B 之前，且都显示已等待时长', async ({ browser }) => {
  // 运行栈里积累了其他人的待审批单，队列按等待时长排序后新单会落在最后几页；用平时没有待审批单的 a_emp2 提交，再按申请人筛选
  const aEmp2 = await Api.login('a_emp2')
  const first = await submitTicket(aEmp2, `E2E 排序 A ${Date.now()}`)
  const second = await submitTicket(aEmp2, `E2E 排序 B ${Date.now()}`)
  try {
    const page = await signedIn(browser, 'a_mgr')
    await openListAndWait(page, '/resource-ticket/approval', /\/res\/tickets\/approvals/)
    const filtered = page.waitForResponse(response => /\/res\/tickets\/approvals\?.*applicant=/.test(response.url()) && response.request().method() === 'GET')
    await page.getByPlaceholder('Name keyword').fill('李四')
    await page.getByRole('button', { name: buttonName('Search') }).click()
    await filtered
    const rows = page.locator('tr.ant-table-row')
    await expect(rows).toHaveCount(2)
    await expect(rows.nth(0).getByTestId(`ticket-link-${first.id}`)).toBeVisible()
    await expect(rows.nth(1).getByTestId(`ticket-link-${second.id}`)).toBeVisible()
    for (const ticket of [first, second])
      await expect(page.getByTestId(`waiting-${ticket.id}`)).toHaveText(/^(< 1m|\d+m)$/)
    await screenshot(page, 'u9-01-approval-queue-oldest-first')
  }
  finally {
    // 撤回本用例的两张，不在运行栈里留下待审批单，下一次运行的筛选结果仍只有新建的两张
    for (const ticket of [first, second])
      await aEmp2.post(`/res/tickets/${ticket.id}/withdraw`, { version: ticket.version })
  }
})

test('表单重复快速点击“提交”只生成 1 张工单', async ({ browser }) => {
  const purpose = `E2E 重复点击 ${Date.now()}`
  const page = await signedIn(browser, 'a_emp1')
  await openPage(page, '/resource-ticket/my')
  await page.getByTestId('new-ticket').click()
  const dialog = modal(page, 'New Request')
  await fillTicketForm(page, dialog, { spec: '2 vCPU / 4 GiB', osImage: 'Debian 12', days: 7, purpose })
  await dialog.getByRole('button', { name: buttonName('Submit') }).dblclick()
  await expect(page.locator('.ant-message')).toContainText('submitted')
  await expect(dialog).toBeHidden()

  const mine = await aEmp1.get('/res/tickets/mine?page=1&pageSize=100')
  expect(mine.data.items.filter((item: any) => item.purpose === purpose)).toHaveLength(1)
  await screenshot(page, 'double-submit-01-single-ticket')
})

test('页面元数据加载失败：追踪页显示错误态与“重试”，我的申请页显示“重新加载”；接口恢复后点击即恢复', async ({ browser }) => {
  const page = await signedIn(browser, 'a_mgr')
  await page.route(META_URL, route => route.fulfill({
    status: 503,
    contentType: 'application/json',
    body: JSON.stringify({ code: 503, message: '服务暂不可用（E2E 注入）', data: null }),
  }))

  await openPage(page, '/resource-ticket/track')
  await expect(page.getByTestId('meta-error')).toContainText('Failed to Load Page Metadata')
  await screenshot(page, 'meta-01-track-meta-error')

  // 我的申请页使用独立的测试标识，确保断言的是该页（而不是正在淡出的追踪页）且其请求已在注入期间失败
  await openPage(page, '/resource-ticket/my')
  await expect(page.getByTestId('meta-reload')).toBeVisible()
  await expect(page.getByTestId('new-ticket')).toHaveCount(0)

  await page.unroute(META_URL)
  await page.getByTestId('meta-reload').click()
  await expect(page.getByTestId('new-ticket')).toBeVisible()
  await expect(page.getByTestId('meta-reload')).toHaveCount(0)

  await page.route(META_URL, route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"code":503,"message":"服务暂不可用（E2E 注入）","data":null}' }))
  await openPage(page, '/resource-ticket/track')
  await expect(page.getByTestId('meta-error')).toBeVisible()
  await page.unroute(META_URL)
  await page.getByTestId('meta-retry').click()
  await expect(page.locator('.track-tabs')).toBeVisible()
  await expect(page.getByTestId('worker-status')).toBeVisible()
  await expect(page.getByTestId('meta-error')).toHaveCount(0)
  await screenshot(page, 'meta-02-track-recovered')
})

const META_URL = /\/res\/tickets\/meta(\?|$)/
const META_503 = { status: 503, contentType: 'application/json', body: JSON.stringify({ code: 503, message: '服务暂不可用（E2E 注入）', data: null }) }

/** 在 DOM 节点上打标记，之后读回：标记还在，说明这个节点没有被卸载后重建 */
async function markNode(locator: Locator): Promise<void> {
  await locator.evaluate((element) => {
    (element as HTMLElement).dataset.e2eMark = 'kept'
  })
}

async function expectNodeKept(locator: Locator): Promise<void> {
  await expect(locator).toHaveAttribute('data-e2e-mark', 'kept')
}

test('页面元数据加载失败（计划 002 AE6）：追踪页重试期间保留入口，仍失败时焦点回到“重试”，恢复后焦点落到当前页签，播报区始终存在', async ({ browser }) => {
  const page = await signedIn(browser, 'a_mgr')
  await page.route(META_URL, route => route.fulfill(META_503))
  await openPage(page, '/resource-ticket/track')
  const retry = page.getByTestId('meta-retry')
  const live = page.getByTestId('meta-live')
  await expect(retry).toBeVisible()
  // 首次自动加载失败不写播报，也不抢焦点
  await expect(live).toHaveText('')
  await expect(retry).not.toBeFocused()
  await markNode(live)

  // 重试中：响应被挂起，入口保留并带加载态
  await page.unroute(META_URL)
  let release!: () => void
  const held = new Promise<void>(resolve => (release = resolve))
  await page.route(META_URL, async (route) => {
    await held
    await route.fulfill(META_503)
  })
  await retry.focus()
  await page.keyboard.press('Enter')
  await expect(retry).toHaveClass(/ant-btn-loading/)
  await expect(live).toHaveText('Reloading page metadata')
  await expect(page.getByTestId('meta-error')).toBeVisible()
  release()

  // 仍失败：入口还在，焦点留在入口
  await expect(live).toHaveText('Failed to reload page metadata')
  await expect(retry).not.toHaveClass(/ant-btn-loading/)
  await expect(retry).toBeFocused()
  await expectNodeKept(live)

  // 恢复：错误块卸载，焦点落到当前激活的页签
  await page.unroute(META_URL)
  await page.keyboard.press('Enter')
  await expect(page.locator('.track-tabs')).toBeVisible()
  await expect(page.getByTestId('meta-error')).toHaveCount(0)
  await expect(page.locator('.track-tabs [role="tab"][aria-selected="true"]')).toBeFocused()
  await expect(live).toHaveText('Page metadata loaded')
  await expectNodeKept(live)
  await screenshot(page, 'meta-03-track-focus-on-active-tab')
})

test('页面元数据加载失败（计划 002 AE6）：我的申请页仍失败时焦点回到“重新加载”，恢复后焦点落到“新建申请”', async ({ browser }) => {
  const page = await signedIn(browser, 'a_mgr')
  await page.route(META_URL, route => route.fulfill(META_503))
  await openPage(page, '/resource-ticket/my')
  const reload = page.getByTestId('meta-reload')
  const live = page.getByTestId('meta-live')
  await expect(reload).toBeVisible()
  await expect(live).toHaveText('')
  await markNode(live)

  await reload.focus()
  await page.keyboard.press('Enter')
  await expect(live).toHaveText('Failed to reload page metadata')
  await expect(reload).toBeFocused()

  await page.unroute(META_URL)
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('new-ticket')).toBeFocused()
  await expect(reload).toHaveCount(0)
  await expect(live).toHaveText('Page metadata loaded')
  await expectNodeKept(live)
})

test('页面元数据加载失败（计划 002 AE5）：审批页仍可审批，空态不误报“暂无待审批的申请”，恢复后焦点落到审批队列区域', async ({ browser }) => {
  const APPROVALS_URL = /\/res\/tickets\/approvals(\?|$)/
  const ticket = await submitTicket(aEmp1, `E2E 审批页元数据失败 ${Date.now()}`)
  const page = await signedIn(browser, 'a_mgr')
  await page.route(META_URL, route => route.fulfill(META_503))
  await openListAndWait(page, '/resource-ticket/approval', APPROVALS_URL)
  const reload = page.getByTestId('meta-reload')
  const live = page.getByTestId('meta-live')

  // 列表与审批操作不依赖元数据：入口可见，待审批的行与“同意”按钮都在（新单可能不在第一页，先打开它所在的页）
  await expect(reload).toBeVisible()
  await showApprovalRow(page, aMgr, ticket.id)
  await expect(ticketRow(page, ticket.id).getByRole('button', { name: buttonName('Approve') })).toBeVisible()
  await screenshot(page, 'meta-04-approval-meta-error')

  // 空态文案：把列表接口替换为空结果后重新进入页面
  const emptyPage = { items: [], meta: { totalItems: 0, itemCount: 0, itemsPerPage: 10, totalPages: 0, currentPage: 1 } }
  await page.route(APPROVALS_URL, route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 200, message: 'success', data: emptyPage }) }))
  await page.reload()
  await expect(page.locator('.ant-table-placeholder')).toContainText('Unable to verify approval scope. Please reload.')
  await expect(page.locator('.ant-table-placeholder')).not.toContainText('No requests pending approval')
  await page.unroute(APPROVALS_URL)

  // 仍失败时点击：焦点回到入口
  await expect(reload).toBeVisible()
  await markNode(live)
  await reload.focus()
  await page.keyboard.press('Enter')
  await expect(live).toHaveText('Failed to reload page metadata')
  await expect(reload).toBeFocused()

  // 恢复后点击：入口消失，焦点落到审批队列区域，空态回到主管的常规文案
  await page.unroute(META_URL)
  await page.keyboard.press('Enter')
  await expect(reload).toHaveCount(0)
  await expect(page.getByTestId('approval-table-region')).toBeFocused()
  await expect(page.getByTestId('approval-table-region')).toHaveAttribute('aria-label', 'Approval Queue')
  await expect(live).toHaveText('Page metadata loaded')
  await expectNodeKept(live)
  await expect(page.locator('.ant-table-placeholder')).toContainText('No requests pending approval')
})

test('详情页并发刷新：先发后到的旧响应不会覆盖操作后的新状态', async ({ browser }) => {
  const ticket = await submitTicket(aEmp1, `E2E 并发刷新 ${Date.now()}`)
  const page = await signedIn(browser, 'a_emp1')
  await openPage(page, `/resource-ticket/detail?id=${ticket.id}`)
  await expect(page.getByTestId('ticket-status')).toContainText('Pending Approval')

  // 挂起下一次详情请求：先取到此刻（待审批）的快照，等撤回完成后再交付，模拟慢请求先发后到
  const DETAIL_URL = new RegExp(`/res/tickets/${ticket.id}(\\?|$)`)
  let releaseStale!: () => void
  const staleReleased = new Promise<void>(resolve => (releaseStale = resolve))
  let heldAt = 0
  await page.route(DETAIL_URL, async (route) => {
    if (heldAt || route.request().method() !== 'GET')
      return route.continue()
    heldAt = Date.now()
    const stale = await route.fetch()
    await staleReleased
    await route.fulfill({ response: stale })
  })

  // 预热撤回确认弹窗（开发服务器首次按需编译较慢），使挂起窗口远小于前端请求超时（10 秒）
  await page.getByTestId('action-withdraw').click()
  await page.locator('.ant-modal-confirm').getByRole('button', { name: buttonName('Cancel') }).click()
  await expect(page.locator('.ant-modal-confirm')).toHaveCount(0)

  await page.getByTestId('refresh').click()
  await expect.poll(() => heldAt).toBeGreaterThan(0)
  await page.getByTestId('action-withdraw').click()
  await page.locator('.ant-modal-confirm').getByRole('button', { name: buttonName('Confirm Withdraw') }).click()
  await expect(page.getByTestId('ticket-status')).toContainText('Withdrawn')

  // 旧响应必须在前端请求超时前交付，页面才会真正处理它；否则本用例证明不了任何事
  expect(Date.now() - heldAt).toBeLessThan(8_000)
  const staleDelivered = page.waitForResponse(response => DETAIL_URL.test(response.url()) && response.request().method() === 'GET')
  releaseStale()
  await staleDelivered
  await page.waitForTimeout(500)
  // 即时读取而非自动重试的断言：否则旧状态被下一次轮询（10 秒）纠正后断言也会通过，掩盖问题
  expect(await page.getByTestId('ticket-status').textContent()).toContain('Withdrawn')
  expect(await page.getByTestId('action-withdraw').count()).toBe(0)
  await page.unroute(DETAIL_URL)
})
