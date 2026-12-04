"""会话级执行策略：审批力度、变更权限、模型覆盖。

这三项是底部 pill 的真实开关 —— 之前只是展示文案，点了不会改变后端行为。
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from infrapilot import db, llm, sessions, skills
from infrapilot.main import app
from infrapilot.models import SessionPolicy, ToolExecutionResult
from infrapilot.orchestrator import start_agent_turn
from infrapilot.runner import session_model, session_policy


@pytest.fixture()
def client():
    with TestClient(app) as c:
        yield c


def _tool_call_response(name: str, arguments: str, call_id: str = "tc-1"):
    fn = SimpleNamespace(name=name, arguments=arguments)
    tool_call = SimpleNamespace(id=call_id, function=fn)
    message = SimpleNamespace(content=None, tool_calls=[tool_call])
    return SimpleNamespace(choices=[SimpleNamespace(message=message)])


def _text_response(content: str):
    message = SimpleNamespace(content=content, tool_calls=None)
    return SimpleNamespace(choices=[SimpleNamespace(message=message)])


class _Recorder:
    """假 LLM：记录每次调用的 model，并按队列返回预设响应。"""

    def __init__(self, responses):
        self._responses = responses
        self.models: list[str] = []

    def client(self):
        recorder = self

        class _Completions:
            async def create(self, **kwargs):
                recorder.models.append(kwargs.get("model"))
                if not recorder._responses:
                    raise AssertionError("fake LLM 没有更多预设响应")
                return recorder._responses.pop(0)

        return SimpleNamespace(chat=SimpleNamespace(completions=_Completions()))


# ---------------------------------------------------------------- 数据模型


def test_old_session_without_policy_falls_back_to_defaults():
    session = sessions.create_session("老会话")
    payload = session.model_dump()
    payload.pop("policy", None)
    legacy = type(session).model_validate(payload)
    assert session_policy(legacy) == {"approvalMode": "confirm", "scope": "allow", "model": None}
    assert session_model(legacy) == llm.reasoning_model()


def test_new_session_gets_default_policy():
    session = sessions.create_session("新会话")
    assert session.policy == SessionPolicy()


# ---------------------------------------------------------------- 路由


def test_policy_endpoint_roundtrip(client):
    sid = client.post("/api/sessions", json={"title": "策略路由"}).json()["id"]
    res = client.post(f"/api/sessions/{sid}/policy", json={"approvalMode": "auto", "scope": "readonly"})
    assert res.status_code == 200
    body = res.json()
    assert body["policy"] == {
        "approvalMode": "auto",
        "scope": "readonly",
        "model": None,
        "taskMode": "auto",
    }
    assert body["session"]["policy"]["approvalMode"] == "auto"
    # 落库后重新读取仍是同一份策略（state_json 持久化）
    assert client.get(f"/api/sessions/{sid}").json()["policy"]["scope"] == "readonly"


def test_policy_endpoint_roundtrip_task_mode(client):
    sid = client.post("/api/sessions", json={"title": "任务模式"}).json()["id"]
    body = client.post(f"/api/sessions/{sid}/policy", json={"taskMode": "general"}).json()
    assert body["policy"]["taskMode"] == "general"
    # 手动锁定后落到 state_json，重开会话仍然是通用模式
    assert client.get(f"/api/sessions/{sid}").json()["policy"]["taskMode"] == "general"


def test_policy_endpoint_rejects_unknown_values(client):
    sid = client.post("/api/sessions", json={"title": "策略校验"}).json()["id"]
    assert client.post(f"/api/sessions/{sid}/policy", json={"approvalMode": "yolo"}).status_code == 400
    assert client.post(f"/api/sessions/{sid}/policy", json={"scope": "write"}).status_code == 400
    assert client.post(f"/api/sessions/{sid}/policy", json={"taskMode": "freeform"}).status_code == 400
    assert client.post(f"/api/sessions/{sid}/policy", json={"model": "gpt-不存在"}).status_code == 400


def test_llm_models_endpoint_lists_enabled_provider_models(client):
    groups = client.get("/api/config/llm-models").json()["groups"]
    assert groups and groups[0]["isDefault"] is True
    ids = [m["id"] for g in groups for m in g["models"]]
    assert "deepseek-v4-flash" in ids and "deepseek-v4-pro" in ids


def test_policy_endpoint_accepts_catalog_model(client):
    sid = client.post("/api/sessions", json={"title": "选模型"}).json()["id"]
    body = client.post(f"/api/sessions/{sid}/policy", json={"model": "deepseek-v4-pro"}).json()
    assert body["policy"]["model"] == "deepseek-v4-pro"


# ---------------------------------------------------------------- Runner 行为


def test_readonly_scope_blocks_mutation_without_approval(monkeypatch):
    from infrapilot import runner

    recorder = _Recorder(
        [
            _tool_call_response("linux__restart_service", '{"host": "local", "service_name": "nginx"}'),
            _text_response("【根因分析结论】\n只读模式下未做变更，置信度 0.6"),
        ]
    )
    monkeypatch.setattr(llm, "get_client", recorder.client)

    async def fake_dispatch(skill, tool, args):
        raise AssertionError("只读锁定时不应真正执行变更")

    monkeypatch.setattr(skills, "dispatch", fake_dispatch)

    session = sessions.create_session("只读锁定")
    sessions.update_session(session.id, lambda s: setattr(s, "policy", SessionPolicy(scope="readonly")))
    checkpoint = asyncio.run(runner.create_initial_checkpoint(session.id, "重启一下 nginx"))
    asyncio.run(runner.run_agent_step(session.id, checkpoint))

    current = sessions.get_session(session.id)
    assert current is not None
    assert current.status != "awaiting_approval"
    assert not current.pendingToolCalls
    blocked = [c for c in current.executedToolCalls if c.tool == "restart_service"]
    assert blocked and blocked[0].result.success is False
    assert "只读锁定" in (blocked[0].result.error or "")


def test_strict_mode_requires_approval_for_readonly_tool(monkeypatch):
    from infrapilot import runner

    recorder = _Recorder(
        [_tool_call_response("k8s__list_pods", '{"namespace": "openstack"}'), _text_response("ok")]
    )
    monkeypatch.setattr(llm, "get_client", recorder.client)

    session = sessions.create_session("严格模式")
    sessions.update_session(session.id, lambda s: setattr(s, "policy", SessionPolicy(approvalMode="strict")))
    checkpoint = asyncio.run(runner.create_initial_checkpoint(session.id, "看下 pod"))
    asyncio.run(runner.run_agent_step(session.id, checkpoint))

    current = sessions.get_session(session.id)
    assert current.status == "awaiting_approval"
    assert current.pendingToolCalls and current.pendingToolCalls[0].risk.requiresApproval
    assert "严格" in current.pendingToolCalls[0].risk.reason


def test_auto_mode_approves_medium_without_prompt(monkeypatch):
    from infrapilot import runner

    recorder = _Recorder(
        [
            _tool_call_response("interpreter__run_python", '{"code": "print(1)"}'),
            _text_response("【根因分析结论】\n已调整限额，置信度 0.8"),
        ]
    )
    monkeypatch.setattr(llm, "get_client", recorder.client)

    async def fake_dispatch(skill, tool, args):
        return ToolExecutionResult(success=True, data={"ran": tool}, durationMs=1)

    monkeypatch.setattr(skills, "dispatch", fake_dispatch)

    session = sessions.create_session("自动放行")
    sessions.update_session(session.id, lambda s: setattr(s, "policy", SessionPolicy(approvalMode="auto")))
    checkpoint = asyncio.run(runner.create_initial_checkpoint(session.id, "跑个脚本汇总一下日志"))
    asyncio.run(runner.run_agent_step(session.id, checkpoint))

    current = sessions.get_session(session.id)
    assert current.status != "awaiting_approval"
    executed = [c for c in current.executedToolCalls if c.tool == "run_python"]
    assert executed and executed[0].result.success is True
    audit = db.list_audit_by_session(session.id)
    assert any(row["approved_by"] == "session-auto" for row in audit)


def test_session_model_overrides_default_model(monkeypatch):
    from infrapilot import runner

    recorder = _Recorder([_text_response("【根因分析结论】\n结论，置信度 0.6")])
    monkeypatch.setattr(llm, "get_client", recorder.client)

    session = sessions.create_session("模型覆盖")
    sessions.update_session(session.id, lambda s: setattr(s, "policy", SessionPolicy(model="deepseek-v4-pro")))
    checkpoint = asyncio.run(runner.create_initial_checkpoint(session.id, "再看一眼"))
    asyncio.run(runner.run_agent_step(session.id, checkpoint))

    assert recorder.models and all(m == "deepseek-v4-pro" for m in recorder.models)


# ---------------------------------------------------------------- helpers
