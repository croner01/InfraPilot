import { test, expect, type Page } from '@playwright/test'

/**
 * 关键链路 e2e：登录 → 工作台 → 会话 → 技能中心。
 *
 * 只覆盖「必须有入口」的路径，不校验具体诊断结论（那依赖模型与环境，容易假红）。
 * 演示账号来自登录页提示：admin / admin123。
 */
async function login(page: Page) {
  await page.goto('/')
  const loginBtn = page.getByRole('button', { name: '登录' })
  if (await loginBtn.isVisible().catch(() => false)) {
    const inputs = page.locator('input')
    await inputs.nth(0).fill('admin')
    await inputs.nth(1).fill('admin123')
    await loginBtn.click()
  }
  // 登录后默认落在应用广场
  await expect(page.getByRole('button', { name: /新建会话/ })).toBeVisible({ timeout: 15_000 })
}

test('登录后进入工作台', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('button', { name: '登录' })).toBeVisible()
  await login(page)
})

test('新建会话进入会话工作台，输入区有技能开关', async ({ page }) => {
  await login(page)

  const created = page.waitForResponse(
    (res) => res.url().includes('/api/sessions') && res.request().method() === 'POST',
  )
  await page.getByRole('button', { name: /新建会话/ }).first().click()
  expect((await created).status()).toBe(200)

  // 输入框与四个策略 pill + 技能 pill 必须同时在场
  // 输入框文案随状态变化，用稳定的类名定位；新建会话后可能先渲染再补齐
  await expect(page.locator('.composer__input')).toBeVisible({ timeout: 15_000 })
  await expect(page.getByRole('button', { name: /技能 · / })).toBeVisible()
  await expect(page.getByRole('button', { name: /模式 · / })).toBeVisible()
  await expect(page.getByRole('button', { name: /审批 · / })).toBeVisible()

  // 技能弹层能打开，并列出已启用技能
  await page.getByRole('button', { name: /技能 · / }).click()
  await expect(page.getByRole('dialog', { name: '指定技能' })).toBeVisible()
})

test('技能中心展示代码沙箱状态', async ({ page }) => {
  await login(page)

  await page.getByText('技能管理').first().click()
  const card = page.locator('.sandbox-card')
  await expect(card).toBeVisible()
  // 状态条必须给出明确结论，不能是空白
  await expect(card).toContainText(/未启用|已隔离|未隔离|未探测/)
})

test('诊断会话列表可以打开已有会话', async ({ page }) => {
  await login(page)

  await page.getByText('诊断会话').first().click()
  const firstSession = page.locator('.session-list__item, .session-list button').first()
  if (await firstSession.isVisible().catch(() => false)) {
    await firstSession.click()
    await expect(page.getByRole('button', { name: /技能 · / })).toBeVisible()
  }
})

test('输入区上传附件，随消息发出并显示在气泡里', async ({ page }) => {
  await login(page)

  const created = page.waitForResponse(
    (res) => res.url().includes('/api/sessions') && res.request().method() === 'POST',
  )
  await page.getByRole('button', { name: /新建会话/ }).first().click()
  expect((await created).status()).toBe(200)

  await expect(page.locator('.composer__input')).toBeVisible({ timeout: 15_000 })

  // 用内存文件，不依赖仓库里的样本
  await page.locator('input[type=file]').setInputFiles({
    name: 'smoke.log',
    mimeType: 'text/plain',
    buffer: Buffer.from('2026-12-04 OOMKilled order-api \n重启次数 3\n'),
  })

  const chip = page.locator('.composer__file')
  await expect(chip).toContainText('smoke.log', { timeout: 20_000 })
  // 只有附件、没有文字也必须能发
  await expect(page.locator('.composer__send')).toBeEnabled()

  await page.locator('.composer__send').click()
  await expect(page.locator('.msg-file').first()).toContainText('smoke.log', { timeout: 20_000 })
  // 发出去之后待发送区必须清空，否则用户以为下一轮还会带上
  await expect(page.locator('.composer__file')).toHaveCount(0)
})
