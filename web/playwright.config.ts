import { defineConfig } from '@playwright/test'

/**
 * e2e 打的是「已部署的环境」，不是本地 dev server。
 *
 * 此前 baseURL 指向 5173 且自起 `npm run dev`，但 vite 的 /api 代理写死 8787，
 * 而日常验证流程是部署到 k3s 后在 30080 上验——结果这两个用例从来没真正跑通过：
 * 一个直接 goto('/') 就期望看到「告警中心」（默认落在应用广场），
 * 另一个找的输入框 placeholder 早已改掉。
 *
 * 现在默认对准线上入口，可用 E2E_BASE_URL 覆盖。
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  retries: 0,
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://127.0.0.1:30080',
    headless: true,
    screenshot: 'only-on-failure',
  },
})
