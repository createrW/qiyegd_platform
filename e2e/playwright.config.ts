import { defineConfig, devices } from '@playwright/test'

const VIEWPORT = { width: 1440, height: 900 }

/**
 * 浏览器 E2E：在 compose 的 e2e 服务中运行，通过服务名访问 web（vite dev，代理 /api 到 api）。
 * 用例共享模拟云模式等全局状态，因此单 worker 串行执行；失败时保留截图与 trace。
 */
export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 15_000 },
  outputDir: 'test-results',
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://web:8088',
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    viewport: VIEWPORT,
    acceptDownloads: true,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  // scripts/devenv.sh e2e 不带 --project 时只跑 chromium；Firefox 与 WebKit 用 e2e:cross 或显式 --project 运行。
  // 三个引擎共享模拟云模式等全局状态，只能串行，不得并行运行多个 project
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: VIEWPORT } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'], viewport: VIEWPORT } },
    { name: 'webkit', use: { ...devices['Desktop Safari'], viewport: VIEWPORT } },
  ],
})
