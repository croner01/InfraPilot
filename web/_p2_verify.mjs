import { chromium } from "playwright"
const b = await chromium.launch()
const p = await b.newPage({ viewport: { width: 1500, height: 980 } })
await p.goto("http://127.0.0.1:30080", { waitUntil: "networkidle" })
const inputs = p.locator("input")
await inputs.nth(0).fill("admin")
await inputs.nth(1).fill("admin123")
await p.getByRole("button", { name: "登录" }).click()
await p.waitForTimeout(3000)

// 技能市场：能力缺口提示
await p.getByText("技能管理", { exact: true }).first().click()
await p.waitForTimeout(2500)
const body = await p.locator("body").innerText()
const limits = body.split("\n").filter((l) => /受能力限制|缺/.test(l))
console.log("LIMITS>>>", JSON.stringify(limits.slice(0, 6)))
await p.screenshot({ path: "/root/InfraPilot/web/_p2_market.png" })

// 系统设置 → MCP Agent：外部 MCP 服务器
await p.getByText("系统设置", { exact: true }).first().click()
await p.waitForTimeout(2000)
await p.getByText("MCP Agent", { exact: true }).first().click()
await p.waitForTimeout(2500)
const t2 = await p.locator("body").innerText()
console.log("MCPBLOCK>>>", JSON.stringify(t2.split("\n").filter((l) => /外部 MCP|个工具|self/.test(l)).slice(0, 8)))
await p.screenshot({ path: "/root/InfraPilot/web/_p2_mcp.png" })
await b.close()
