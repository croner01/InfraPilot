# 会话「卡住」的判定、收尾与呈现

## 现场（2026-11-27 12:07）

诊断会话列表里有一条永远显示「执行中」的会话：22 次只读调用、进度已到第 4 步、
`已 38m44s 无新输出`。点进去看不到正在跑什么，中止也没反应。

真实事件流（`timeline_events`）：

| 时间 (UTC) | 事件 |
| --- | --- |
| 03:29:19 | 子 Agent 会话创建（`subagent__task` 派发，`maxIterations=6`） |
| 03:29:20–03:30:07 | 6 轮迭代、22 次 `prom.instant_query`（参数全部不同，`cache_hit=0`） |
| 03:30:08 | `status: max_iterations_reached` → `done` |
| 03:30:08 | 兜底结论请求失败：`400 This response_format type is unavailable now` |
| 04:17:54 | 用户点「中止」，会话被置为 closed（只是这一次靠人工收尾） |

## 三条根因

1. **结论请求没有降级**：`_conclude_from_existing_evidence` 只发一次
   `response_format=json_schema`。DeepSeek 不支持该类型，直接 400；异常被
   `except` 吞掉只 `print`，于是既没有结论、也没有 `concluded`。
2. **正常返回不收敛终态**：`orchestrator._run_turn` 只在异常/中断时写 `closed`；
   迭代用尽属于「正常 return」，状态就永远停在 `executing`。
   进程重启杀掉 asyncio 任务也会留下同样的僵尸。
3. **前端无从得知**：状态来自业务字段，不知道「是否真有任务在跑」；停滞提示只有
   「多久没输出」，没有原因；失败原因只进容器日志。

## 修复

| 层 | 改动 |
| --- | --- |
| 结论请求 | `_request_conclusion` 逐级降级：`json_schema` → `json_object`（schema 塞进 prompt）→ 纯文本（正则解析） |
| 失败留痕 | 三条都失败时写 `session.lastError` + 广播 `conclusion_failed`，不再只打印 |
| 终态收敛 | 迭代用尽分支、`_finalize_if_running`（轮次正常返回）都保证「仍在 running → closed」；`awaiting_approval` 除外 |
| 看门狗 | `sweep_stalled_sessions`：状态属于 running、**内存里没有活动任务**、静默 ≥ `INFRAPILOT_STALL_SECONDS`（默认 180s）→ closed + `status: stalled` + `done`，并把原因写进 `lastError`。启动时也扫一次（进程重启留下的僵尸） |
| 预算 | 子 Agent `max_iterations` 默认 8→12，工具参数下限 8；最后一轮注入「禁止再调工具、直接给结论」，该提示不写进持久历史 |
| 接口 | `GET /api/sessions` 与 `/sessions/{id}` 增加 `live / lastEventAt / lastEventType / idleSeconds / stalled / lastError`；`sessions` 表新增 `last_error` 列（列表无需解析 state_json） |
| 前端 | 列表与顶栏状态用 `sessionStateLabel`（僵尸显示「已停滞」而不是「执行中」）；标题下横幅给出「后端已无活动轮次 · 最后活动 HH:MM:SS（N 分钟前）· 失败原因」+「结束会话」；已关闭但有 `lastError` 时仍显示「本轮异常结束 …」；右栏停滞时补一行原因，状态条同步显示 `已停滞` |

## 配置

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `INFRAPILOT_STALL_SECONDS` | 180 | 静默多久判定为停滞（下限 30） |
| `INFRAPILOT_STRUCTURED_RCA` | 1 | 关掉则跳过结构化尝试，直接纯文本 |

## 自查 SQL

```sql
-- 还在「跑」但其实是僵尸的会话（进程内无任务时，看门狗 15s 内会收掉）
SELECT s.id, s.title, s.status, s.updated_at,
       (SELECT MAX(timestamp) FROM timeline_events e WHERE e.session_id = s.id) AS last_event
FROM sessions s
WHERE s.status IN ('intake','planning','executing','reflecting','remediating')
ORDER BY s.updated_at DESC;

-- 收尾失败的会话
SELECT id, title, status, last_error FROM sessions WHERE last_error IS NOT NULL
ORDER BY updated_at DESC LIMIT 20;

-- 迭代用尽且没有结论（比例过高说明预算不够或任务过宽）
SELECT s.id, s.status, s.iteration, s.max_iterations, s.last_error
FROM sessions s WHERE s.iteration >= s.max_iterations ORDER BY s.updated_at DESC LIMIT 20;
```

## 验证

- 后端 `pytest -q`：361 passed（新增 `tests/test_stall_recovery.py` 8 条）
- 前端 `npm run build` 通过、`vitest run` 43 文件 / 171 用例
- 用线上数据库副本实跑：启动即回收真实僵尸会话（closed + `stalled` 事件 + `lastError`）；
  Playwright 实测列表显示「已停滞」、顶栏横幅给出 14 分钟前的时间与原因、右栏状态同为「已停滞」；
  自动收尾后横幅改为「本轮异常结束 …」且不再显示按钮
