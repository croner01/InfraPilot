# 同一只读查询被重复执行：成因与治理

> 现象：审计里 `prom.instant_query` 在同一秒成对出现（09:44:02 两条、09:44:08 两条），
> 后面还有零散几条。运维看审计时无法判断这是「查了 6 个不同维度」还是「把同一条 PromQL 查了 6 遍」。

## 1. 成因（按实际发生概率排序）

| # | 成因 | 特征 | 之前为什么没兜住 |
| --- | --- | --- | --- |
| 1 | **模型在一轮里并行发出两条相同 tool_call** | 两条审计时间戳几乎相同（同秒） | `parallel_tool_calls=true`，代码只按 tool_call_id 逐条执行，没有按参数去重 |
| 2 | **同一会话被提交了两轮** | 两轮各自从同一 checkpoint 起跑，查询成对且数量翻倍 | `POST /messages` 无幂等、前端 `handleSend` 只判断 input 不判断在途；`begin_turn` 只登记不互斥，两个协程并发跑同一 checkpoint 并互相覆盖状态 |
| 3 | **上下文压缩 / 证据缺口追问后「忘记查过」** | 重复发生在多轮之后，间隔几十秒 | 压缩摘要只留文字要点，提示里的「已执行工具」只有工具名、不带参数，模型无法判断查的是不是同一条 |
| 4 | **审计不展示参数** | 界面上多行长得一样 | 审计面板只渲染 `skill.tool`，看不到 args —— 让第 1/3 类无法被人工识别 |

## 2. 三层治理

### 2.1 会话级只读结果缓存（`infrapilot/tool_cache.py`）

- 键：`session_id | skill.tool | sha256(规范化 args)`；**不跨会话共享**，避免把 A 会话的现场结论带进 B 会话。
- 只缓存 `readonly` 且 `success=True` 的结果；变更类执行后 `invalidate(session)`，因为现场已变。
- TTL 默认 90s（`INFRAPILOT_TOOL_CACHE_TTL`，设为 0 关闭）：覆盖「同轮重复」和「紧接着的重查」，又不会让模型长时间看到过期指标。
- 命中返回 `cached=True, durationMs=0`，**仍写一条审计**（`cache_hit=1`）：复用了谁的结果、哪次是实查，都可追溯。

### 2.2 同批去重（`runner.flush_readonly_batch`）

一轮里的只读调用本来就会并发执行；现在先按 `(skill, tool, 规范化 args)` 分组，**每组只真正执行一次**，其余复用首个结果并标 `cached`。
每个 `tool_call_id` 仍各自写一条 tool 消息——OpenAI 协议要求调用与结果一一对应，缺一条后续请求会 400。

### 2.3 让模型「记得自己查过」

- 新增 `util.describe_tool_args`：把参数压成 `query=rate(http_requests_total[5m])` 这种一行人读摘要。
- 证据缺口追问与恢复上下文里的「已执行」清单改为**带参数**（`runner.executed_query_digest`）。
- 上下文压缩时，从 assistant 的 `tool_calls` 里确定性地抽出「已执行的查询」写进压缩摘要的 `## 已执行的查询（参数相同不要重跑）`——不依赖 LLM 摘要是否记得。

### 2.4 轮次串行化与提交幂等

- `sessions.turn_lock(session_id)`：`start_agent_turn` / `resume_agent_turn` 整段持锁，**load checkpoint 也在锁内**。后到的轮次排队并广播 `turn_queued`，不会再出现两份 checkpoint 并发推进。
- `POST /sessions/{id}/messages`：同内容在 5s 内重复提交返回 `{accepted: true, duplicate: true}`，不广播 `user_message`、不起新轮次。
- 前端 `handleSend` 用 `sendingRef` 拦截并在 `await` 前清空输入框（state 是异步的，仅靠 `loading` 挡不住连击）。

### 2.5 审计可读性

审计每行新增参数摘要（`query=…` / `namespace=…`，hover 看完整参数），命中缓存的行带「缓存」徽标。
这样「同一条 query 查 6 次」和「6 个不同维度」在界面上能一眼分开。

## 3. 自查 SQL

```sql
-- 同一会话里被重复执行最多的参数
SELECT tool, args, COUNT(*) AS times, SUM(cache_hit) AS reused
FROM audit_log
WHERE session_id = ?
GROUP BY tool, args
HAVING times > 1
ORDER BY times DESC;
```

`reused > 0` 说明缓存已生效；`times - reused` 才是真正打到数据源的次数。

## 4. 配置

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `INFRAPILOT_TOOL_CACHE_TTL` | `90` | 只读缓存 TTL（秒），`0` 关闭 |

## 5. 验证

- 后端 `pytest -q`：**353 passed**（新增 `tests/test_query_dedup.py` 12 条：缓存命中/参数顺序/会话隔离/变更清缓存/失败不缓存/TTL=0/同批去重/不同参数不合并/重复提交幂等/已查清单带参数/压缩保留清单）。
- 前端：`tsc --noEmit` 通过、`vitest run` **42 文件 / 164 用例**、`vite build` 通过。
- Playwright 实测（临时数据副本，未碰真实库）：审计 6 行全部显示参数摘要，其中 2 行带「缓存」徽标，控制台 0 错误。
