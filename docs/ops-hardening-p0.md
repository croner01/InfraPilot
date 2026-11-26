# 运维加固 P0：索引、回放瘦身、LLM 重试、审批 TTL、统一脱敏

这一批改动针对的不是「界面好不好看」，而是**随使用量增长才暴露**的问题：
会话越长、工具越多，回放越慢、存储越涨、一次 429 就让整个诊断白跑。

## 改了什么

| # | 问题 | 改法 | 位置 |
|---|---|---|---|
| 1 | 全库零索引，`timeline_events` 按 `session_id` 全表扫 | `init_db` 里补 14 个 `CREATE INDEX IF NOT EXISTS`（timeline/audit/llm_calls/approvals/sessions/artifacts…） | `db.py` `INDEXES` |
| 2 | `checkpoint_saved` 把**整份历史**既落 timeline 又推前端，前端还直接丢弃 | 实时侧只广播 `{iteration,status,historyLength}` 且不落库；回放查询顺带过滤历史遗留的 `checkpoint_saved` 行 | `runner._emit_checkpoint`、`db.list_timeline_events` |
| 3 | LLM 调用裸调，无重试无超时 | `llm.stream_chat`：限流/连接/5xx 指数退避重试（默认 3 次），客户端级超时；**已吐字后不再重试**，避免同一段话出现两遍 | `llm.py` |
| 4 | 每次迭代新建 `AsyncOpenAI`，重复 TCP+TLS 握手 | 按 `(key, base_url)` 缓存客户端，配置热更新靠缓存键自然失效；`max_retries=0` 防与上层重试叠乘 | `llm.get_client` |
| 5 | 审批无有效期，critical 动作没人处理就永久挂起 | `approvals.expires_at` + 调度器定时清扫 + 网关注入前校验 + 投票时惰性判定；过期置 `expired`、广播 `approval_expired`、会话收敛 | `db.py`、`scheduler.sweep_expired_approvals`、`gateway.py` |
| 6 | 脱敏分散在各 skill，k8s / openstack / mcp 一处都没有 | 网关注入后统一走 `_redact_result`（data/stdout/stderr/error 全递归脱敏），审计里的 `args` 也过一遍 | `redact.redact_value`、`gateway.py` |

## 可调参数

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `APPROVAL_TTL_MINUTES` | `30` | 审批有效期。`0` 关闭过期机制（退回旧行为）；测试里用负数构造「已过期」 |
| `LLM_TIMEOUT_S` | `300` | 单次请求超时。流式长回答可能很久，不建议低于 60 |
| `INFRAPILOT_STRUCTURED_RCA` | `1` | 原有开关，未改动 |

## 验证

- 后端 `pytest`：**331 passed**（改前 318 passed / 2 failed）。新增 `tests/test_ops_hardening.py` 11 条，覆盖索引存在、回放过滤、限额倒序、审批默认有效期、过期投票被拒、清扫、网关拒绝超时审批、嵌套脱敏、网关脱敏、重试成功、已吐字不重试。
- 修掉的两个既有红用例其实是**测试自身写错**：`mc.ping()` 是协程没 await；JWT 解码没传 `audience`。
- 前端：`tsc -b` 通过，`vitest` **37 文件 / 135 用例全绿**。顺手把 `e2e/**` 从 vitest 的 include 里排除（Playwright 用例被 vitest 收集会让整套测试变红）。
- 老库迁移实测：对既有 `data/infrapilot.sqlite` 跑 `init_db()`，索引补齐到 14 个、`expires_at` 列就位。**注意**：`INDEXES` 必须在 `ALTER TABLE` 之后执行——先建索引会因新列不存在直接抛 `no such column: expires_at`。

## 已知遗留

- `tests/test_interpreter.py::test_run_python_timeout` 在**全量并发**时偶发失败，单跑稳定通过，属既有的超时竞态。
- P1 未做：前端流式渲染收敛（`React.memo` + delta 批处理）、失败步骤重试、轨迹跳正文高亮、计划门、导出工单。
- 线上镜像仍是 56 天前的 v1.0.0，以上改动要 `docker build` + push + `kubectl set image` 才会生效。
