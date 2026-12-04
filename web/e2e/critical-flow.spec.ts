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

/**
 * 本地技能：上传 zip → 出现在已导入结果 → 详情能看到文件树 → 卸载清理。
 *
 * 自己造 zip（stored 无压缩）而不是往仓库塞二进制样本：用例要能单独跑，
 * 也不想为了一个 40 行格式引入打包依赖。
 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  return table
})()

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function makeZip(files: Record<string, string>): Buffer {
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8')
    const data = Buffer.from(content, 'utf8')
    const crc = crc32(data)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6) // 文件名按 UTF-8
    local.writeUInt16LE(0, 8) // stored
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    parts.push(local, nameBuf, data)

    const head = Buffer.alloc(46)
    head.writeUInt32LE(0x02014b50, 0)
    head.writeUInt16LE(20, 4)
    head.writeUInt16LE(20, 6)
    head.writeUInt16LE(0x0800, 8)
    head.writeUInt32LE(crc, 16)
    head.writeUInt32LE(data.length, 20)
    head.writeUInt32LE(data.length, 24)
    head.writeUInt16LE(nameBuf.length, 28)
    head.writeUInt32LE(offset, 42)
    central.push(head, nameBuf)

    offset += local.length + nameBuf.length + data.length
  }
  const centralSize = central.reduce((n, b) => n + b.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(Object.keys(files).length, 8)
  eocd.writeUInt16LE(Object.keys(files).length, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, ...central, eocd])
}

test('本地技能页上传 zip，详情能看文件树，卸载后清理干净', async ({ page }) => {
  await login(page)

  const skillName = `e2e-upload-${Date.now()}`
  const zip = makeZip({
    'SKILL.md': `---\nname: ${skillName}\ndescription: e2e 上传验证用，可随时卸载\n---\n\n# e2e\n\n正文\n`,
    'scripts/run.py': 'print(1)\n',
  })

  await page.getByText('技能管理').first().click()
  await page.getByRole('button', { name: /本地技能/ }).click()

  await page.locator('input[type=file]').setInputFiles({
    name: `${skillName}.zip`,
    mimeType: 'application/zip',
    buffer: zip,
  })
  await page.getByRole('button', { name: '上传并导入' }).click()

  // 导入结果必须点名装了哪些技能，否则用户不知道下一步去哪看
  await expect(page.locator('.skill-import-result')).toContainText(skillName, { timeout: 30_000 })

  await page.locator('.skill-import-result .chip--link').first().click()
  const detail = page.locator('.skill-detail')
  await expect(detail).toContainText(skillName)
  await expect(detail.locator('.skill-detail__files')).toContainText('run.py')

  // 清理：用例自己装的就自己卸，别把测试技能留在线上
  page.once('dialog', (dialog) => void dialog.accept())
  await page.getByRole('button', { name: /已安装技能/ }).click()
  const card = page.locator('.skill-package-card', { hasText: skillName })
  await expect(card).toBeVisible({ timeout: 15_000 })
  await card.getByRole('button', { name: '卸载' }).click()
  await expect(page.locator('.skill-package-card', { hasText: skillName })).toHaveCount(0, { timeout: 15_000 })
})

test('2MB 附件能上传，不被网关拦成 413', async ({ page }) => {
  await login(page)

  const created = page.waitForResponse(
    (res) => res.url().includes('/api/sessions') && res.request().method() === 'POST',
  )
  await page.getByRole('button', { name: /新建会话/ }).first().click()
  expect((await created).status()).toBe(200)
  await expect(page.locator('.composer__input')).toBeVisible({ timeout: 15_000 })

  // nginx 默认 client_max_body_size 是 1MB，2MB 正好越过这条线
  const payload = Buffer.alloc(2 * 1024 * 1024, 0x41)
  await page.locator('input[type=file]').setInputFiles({
    name: 'capture-big.log',
    mimeType: 'text/plain',
    buffer: payload,
  })

  await expect(page.locator('.composer__file')).toContainText('capture-big.log', { timeout: 30_000 })
  // 上传失败时这里会出现红色原因（历史 bug 是整页 HTML）
  await expect(page.locator('.composer__files-error')).toHaveCount(0)
})
