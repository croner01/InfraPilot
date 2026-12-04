"""Agent 循环 + 审批中断/恢复的端到端测试（用假 LLM，不依赖网络）。"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

from infrapilot import db, llm, skills, sessions
from infrapilot.checkpoint import load_checkpoint, repair_tool_replies, save_checkpoint
from infrapilot.models import AgentCheckpoint, ToolExecutionResult
from infrapilot.orchestrator import resume_agent_turn, start_agent_turn


def _tool_call_response(name: str, arguments: str, call_id: str = "tc-1"):
    fn = SimpleNamespace(name=name, arguments=arguments)
    tool_call = SimpleNamespace(id=call_id, function=fn)
    message = SimpleNamespace(content=None, tool_calls=[tool_call])
    return SimpleNamespace(choices=[SimpleNamespace(message=message)])


def _multi_tool_call_response(calls: list[tuple[str, str, str]]):
    """一次发多个 tool_calls（并行调用）：calls = [(name, arguments, call_id), ...]。"""
    tool_calls = [SimpleNamespace(id=cid, function=SimpleNamespace(name=name, arguments=args)) for name, args, cid in calls]
    message = SimpleNamespace(content=None, tool_calls=tool_calls)
    return SimpleNamespace(choices=[SimpleNamespace(message=message)])


def _assert_tool_pairs(messages) -> None:
    """复刻模型服务端的校验：assistant 的每个 tool_call_id 都必须有一条 tool 结果。

    缺一条就是实测到的 `400 insufficient tool messages following tool_calls message`，
    这里在假 LLM 侧直接断言，避免「历史非法」这种问题在真机上才暴露。
    """
    index = 0
    while index < len(messages):
        message = messages[index]
        calls = message.get("tool_calls") or []
        if message.get("role") != "assistant" or not calls:
            index += 1
            continue
        answered = set()
        cursor = index + 1
        while cursor < len(messages) and messages[cursor].get("role") == "tool":
            answered.add(messages[cursor].get("tool_call_id"))
            cursor += 1
        missing = [call.get("id") for call in calls if call.get("id") not in answered]
        assert not missing, f"assistant(tool_calls) 缺少 tool 回复: {missing}"
        index = cursor


def _text_response(content: str):
    message = SimpleNamespace(content=content, tool_calls=None)
    return SimpleNamespace(choices=[SimpleNamespace(message=message)])


class _FakeCompletions:
    def __init__(self, responses):
        # 共享同一个队列：llm.get_client() 每次都会新建 client，必须保证响应只被消费一次
        self._responses = responses

    async def create(self, **kwargs):
        _assert_tool_pairs(kwargs.get("messages") or [])
        if not self._responses:
            raise AssertionError("fake LLM 没有更多预设响应")
        return self._responses.pop(0)


class _FakeClient:
    def __init__(self, responses):
        self.chat = SimpleNamespace(completions=_FakeCompletions(responses))


def test_high_risk_tool_interrupts_for_approval_then_resumes(monkeypatch):
    responses = [
        _tool_call_response(
            "linux__restart_service", '{"host": "local", "service_name": "nginx"}'
        ),
        _text_response("【根因分析结论】\nnginx 服务异常退出，置信度 0.92"),
    ]
    fake_client = _FakeClient(responses)
    monkeypatch.setattr(llm, "get_client", lambda: fake_client)

    async def fake_dispatch(skill, tool, args):
        return ToolExecutionResult(success=True, data={"restarted": tool}, durationMs=2)

    monkeypatch.setattr(skills, "dispatch", fake_dispatch)

    session = sessions.create_session("审批回路测试")
    asyncio.run(start_agent_turn(session.id, "生产环境有服务一直重启,帮我看看什么原因"))

    session = sessions.get_session(session.id)
    assert session.status == "awaiting_approval"
    assert len(session.pendingToolCalls) == 1
    approval_id = session.pendingToolCalls[0].approvalId
    assert approval_id
    approval = db.get_approval(approval_id)
    assert approval["decision"] == "pending"
    assert approval["risk_level"] == "high"

    # 审批通过后恢复执行
    db.decide_approval(approval_id, "approved", "on-call")
    asyncio.run(resume_agent_turn(session.id, approval_id))

    session = sessions.get_session(session.id)
    assert session.status == "concluded"
    assert session.rootCause is not None
    assert "nginx" in session.rootCause.summary
    assert session.pendingToolCalls == []
    assert len(session.executedToolCalls) == 1

    audits = db.list_audit_by_session(session.id)
    assert len(audits) == 1
    assert audits[0]["tool"] == "restart_service"
    assert audits[0]["approved_by"] == "on-call"
    assert audits[0]["risk_level"] == "high"

    # 审批中断点已持久化（可重启恢复）
    assert db.load_checkpoint_db(session.id) is not None


def test_readonly_tool_executes_without_approval_and_records_evidence(monkeypatch):
    responses = [
        _tool_call_response("linux__get_cpu_usage", '{"host": "local"}'),
        _text_response("【根因分析结论】\nCPU 正常，置信度 0.8"),
    ]
    fake_client = _FakeClient(responses)
    monkeypatch.setattr(llm, "get_client", lambda: fake_client)

    async def fake_dispatch(skill, tool, args):
        return ToolExecutionResult(success=True, stdout="top output", durationMs=1)

    monkeypatch.setattr(skills, "dispatch", fake_dispatch)

    session = sessions.create_session("只读工具测试")
    asyncio.run(start_agent_turn(session.id, "看看 CPU 使用率"))
    session = sessions.get_session(session.id)

    assert session.status == "concluded"
    assert len(session.evidence) == 1
    assert session.evidence[0].type == "linux.get_cpu_usage"
    audits = db.list_audit_by_session(session.id)
    assert len(audits) == 1 and audits[0]["success"] == 1
    assert audits[0]["approved_by"] is None


def test_timeline_events_are_persisted(monkeypatch):
    responses = [_text_response("这是通用的排查流程说明。")]
    fake_client = _FakeClient(responses)
    monkeypatch.setattr(llm, "get_client", lambda: fake_client)

    session = sessions.create_session("事件持久化测试")
    asyncio.run(start_agent_turn(session.id, "如何排查 OOM"))

    types = [row["type"] for row in db.list_timeline_events(session.id)]
    assert "session_created" in types
    assert "user_message" in types or "assistant_message" in types
    # checkpoint_saved 改为「只广播不落库」：checkpoint 本体在 session_checkpoints 表，
    # timeline 里不再堆积整份历史快照（旧行为会让一次会话涨到几 MB）
    assert "checkpoint_saved" not in types
    assert db.load_checkpoint_db(session.id) is not None
    assert "done" in types


def test_approval_pause_runs_sibling_tool_calls_after_resume(monkeypatch):
    """一条要审批、一条只读：审批中断后，只读那条恢复时必须补跑并补上 tool 回复。

    线上实测：模型并行发 [sandbox.run(要审批), workspace.list_files]，循环在审批点 return，
    list_files 既没执行也没有 tool 结果；审批通过、执行完 sandbox.run 后下一次请求直接
    400 `insufficient tool messages following tool_calls message`，会话再也接不回去。
    """
    responses = [
        _multi_tool_call_response(
            [
                ("linux__restart_service", '{"host": "local", "service_name": "nginx"}', "tc-1"),
                ("linux__get_cpu_usage", '{"host": "local"}', "tc-2"),
            ]
        ),
        _text_response("【根因分析结论】\nnginx 异常退出，置信度 0.9"),
    ]
    fake_client = _FakeClient(responses)
    monkeypatch.setattr(llm, "get_client", lambda: fake_client)

    async def fake_dispatch(skill, tool, args):
        return ToolExecutionResult(success=True, data={"tool": tool}, durationMs=1)

    monkeypatch.setattr(skills, "dispatch", fake_dispatch)

    session = sessions.create_session("并行调用审批测试")
    asyncio.run(start_agent_turn(session.id, "nginx 一直重启，帮我看看"))

    session = sessions.get_session(session.id)
    assert session.status == "awaiting_approval"
    checkpoint = load_checkpoint(session.id)
    deferred = [c["id"] for c in checkpoint.deferredToolCalls]
    assert deferred == ["tc-2"], "审批点之后的调用必须被记下来，不能直接丢"

    approval_id = session.pendingToolCalls[0].approvalId
    db.decide_approval(approval_id, "approved", "on-call")
    asyncio.run(resume_agent_turn(session.id, approval_id))

    session = sessions.get_session(session.id)
    assert session.status == "concluded"
    checkpoint = load_checkpoint(session.id)
    # 两条调用都必须有结果，且顺序与模型发起时一致
    replies = [m["tool_call_id"] for m in checkpoint.history if m.get("role") == "tool"]
    assert replies == ["tc-1", "tc-2"]
    assert checkpoint.deferredToolCalls == []
    assert {c.tool for c in session.executedToolCalls} == {"restart_service", "get_cpu_usage"}


def test_repair_tool_replies_fills_gap_in_middle():
    """历史中段留下缺口时也要补齐：否则之后每一轮请求都会被判非法。"""
    broken = AgentCheckpoint(
        sessionId="s-broken",
        history=[
            {"role": "system", "content": "sys"},
            {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {"id": "a", "type": "function", "function": {"name": "sandbox__run", "arguments": "{}"}},
                    {"id": "b", "type": "function", "function": {"name": "workspace__list_files", "arguments": "{}"}},
                ],
            },
            {"role": "tool", "tool_call_id": "a", "content": "ok"},
            {"role": "user", "content": "继续"},
        ],
    )

    assert repair_tool_replies(broken) == 1
    assert [m["role"] for m in broken.history] == ["system", "assistant", "tool", "tool", "user"]
    assert broken.history[3]["tool_call_id"] == "b"
    assert "skipped" in broken.history[3]["content"]
    # 幂等：补齐后再次调用不该重复插入
    assert repair_tool_replies(broken) == 0


def test_broken_checkpoint_from_earlier_turn_does_not_poison_next_turn(monkeypatch):
    """400 之后会话被关掉：用户再发一条消息时，历史里的旧缺口必须先被修掉。"""
    session = sessions.create_session("断点会话")
    save_checkpoint(
        AgentCheckpoint(
            sessionId=session.id,
            history=[
                {"role": "system", "content": "sys"},
                {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [
                        {"id": "a", "type": "function", "function": {"name": "sandbox__run", "arguments": "{}"}},
                        {"id": "b", "type": "function", "function": {"name": "workspace__list_files", "arguments": "{}"}},
                    ],
                },
                {"role": "tool", "tool_call_id": "a", "content": "ok"},
            ],
        )
    )

    responses = [_text_response("继续排查后给出的结论")]
    monkeypatch.setattr(llm, "get_client", lambda: _FakeClient(responses))

    asyncio.run(start_agent_turn(session.id, "继续"))
    session = sessions.get_session(session.id)

    assert session.status in ("closed", "concluded", "completed")
    checkpoint = load_checkpoint(session.id)
    answered = {m.get("tool_call_id") for m in checkpoint.history if m.get("role") == "tool"}
    assert answered == {"a", "b"}

