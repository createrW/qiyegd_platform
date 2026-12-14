/**
 * 浏览器观察者（AE8 在线状态部分）：由 `scripts/devenv.sh crash-test --with-browser` 在后台启动。
 * 登录后写入 logged-in 信号，等待宿主脚本写入开通中的工单 id；随后打开详情页，依次观察执行器徽标
 * “离线”→（刷新并核对接口）→“在线”，最后等待工单“已开通”。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { expect, test } from '@playwright/test'

import { Api } from '../support/api'
import { closeRedis } from '../support/redis'
import { expectDetailMatchesApi, loginUI, openPage, screenshot } from '../support/ui'

const SIGNAL_DIR = process.env.E2E_SIGNAL_DIR

test.skip(!SIGNAL_DIR, '仅由 scripts/devenv.sh crash-test --with-browser 启动')

test.afterAll(() => closeRedis())

test('AE8（在线状态）：崩溃恢复期间详情页徽标先离线后在线，刷新后与接口一致，工单最终“已开通”', async ({ page }) => {
  const signals = SIGNAL_DIR!
  const employee = await Api.login('a_emp1')
  await loginUI(page, 'a_emp1')
  mkdirSync(signals, { recursive: true })
  writeFileSync(path.join(signals, 'logged-in'), new Date().toISOString())

  const ticketFile = path.join(signals, 'ticket-id')
  await expect.poll(() => existsSync(ticketFile), { timeout: 120_000, intervals: [300] }).toBe(true)
  const ticketId = Number(readFileSync(ticketFile, 'utf8').trim())

  await openPage(page, `/resource-ticket/detail?id=${ticketId}`)
  await expect(page.getByTestId('ticket-status')).toHaveText('Provisioning')
  const badge = page.getByTestId('worker-status')

  // worker 被 kill -9 后，心跳键 15 秒过期，徽标每 5 秒刷新
  await expect(badge).toContainText('Worker Offline', { timeout: 60_000 })
  await expect(badge).toContainText('Provisioning will resume once a worker is back online')
  await screenshot(page, 'ae8-03-worker-offline-while-provisioning')

  await page.reload()
  const offlineSnapshot = await expectDetailMatchesApi(page, employee, ticketId)
  expect(offlineSnapshot.ticket.status).toBe('PROVISIONING')
  await expect(badge).toContainText('Worker Offline')

  await expect(badge).toContainText('Worker Online', { timeout: 120_000 })
  await screenshot(page, 'ae8-04-worker-back-online')

  await expect(page.getByTestId('ticket-status')).toHaveText('Provisioned', { timeout: 90_000 })
  const final = await expectDetailMatchesApi(page, employee, ticketId)
  expect(final.executions[0].attempts.some((attempt: any) => attempt.status === 'INTERRUPTED')).toBe(true)
  await expect(page.locator('.ant-timeline')).toContainText('Attempt Interrupted')
  await screenshot(page, 'ae8-05-provisioned-after-worker-restart')
})
