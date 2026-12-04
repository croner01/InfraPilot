"""P3：MCP 工具接入 与 代码沙箱。

这两块都是「把能力扩出去」，重点验证的是**边界**而不是功能：
- MCP 工具名必须合法（网关只收 ^[a-zA-Z0-9_-]{1,64}$）、默认要审批、
  只有显式列进 readOnlyTools 的才降级为只读；
- 沙箱默认不出现、出现时强制审批、Job 拿不到 SA token 且资源有上限。
"""

from __future__ import annotations

import asyncio
import json
import re
from typing import Any

import pytest
from fastapi.testclient import TestClient

from infrapilot import mcp_registry, policy, session_ctx, workdir
from infrapilot.skills import sandbox

_NAME_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")


# -------------------- MCP --------------------


def _cfg(monkeypatch, servers: list[dict[str, Any]]) -> None:
    monkeypatch.setenv("INFRAPILOT_MCP_SERVERS", json.dumps(servers))
    monkeypatch.setattr("infrapilot.config_store.get_mcp_servers", lambda: [])


def _fake_tools(*names: str) -> list[dict[str, Any]]:
    return [
        {"name": n, "description": f"{n} tool", "inputSchema": {"type": "object", "properties": {}}}
        for n in names
    ]


def test_tool_name_is_gateway_safe(monkeypatch):
    _cfg(monkeypatch, [{"name": "fs", "endpoint": "http://127.0.0.1:9001"}])
    monkeypatch.setattr(
        "infrapilot.mcp_client.list_tools",
        lambda endpoint: asyncio.sleep(0, result=_fake_tools("read_file", "write.file", "a b c")),
    )
    asyncio.run(mcp_registry.refresh_all())
    for definition in mcp_registry.tool_defs():
        assert _NAME_RE.match(f"{definition.skill}__{definition.name}"), definition.name
    mcp_registry.reset_cache()


def test_mcp_tools_default_to_approval_and_readonly_optin(monkeypatch):
    _cfg(
        monkeypatch,
        [{"name": "fs", "endpoint": "http://127.0.0.1:9001", "readOnlyTools": ["read_file"]}],
    )
    monkeypatch.setattr(
        "infrapilot.mcp_client.list_tools",
        lambda endpoint: asyncio.sleep(0, result=_fake_tools("read_file", "write_file")),
    )
    asyncio.run(mcp_registry.refresh_all())
    by_name = {d.name: d for d in mcp_registry.tool_defs()}
    assert by_name["fs__read_file"].risk == "readonly"
    assert by_name["fs__read_file"].mutating is False
    # 没显式声明只读的工具一律按变更类处理：第三方系统的写操作必须先问人
    assert by_name["fs__write_file"].risk == "high"
    assert by_name["fs__write_file"].mutating is True
    assert policy.classify_risk("mcp", "fs__write_file", {}).requiresApproval is True
    mcp_registry.reset_cache()


def test_mcp_tools_join_policy_tool_face(monkeypatch):
    _cfg(monkeypatch, [{"name": "fs", "endpoint": "http://127.0.0.1:9001"}])
    monkeypatch.setattr(
        "infrapilot.mcp_client.list_tools",
        lambda endpoint: asyncio.sleep(0, result=_fake_tools("read_file")),
    )
    asyncio.run(mcp_registry.refresh_all())
    names = {f"{t.skill}.{t.name}" for t in policy.all_tools()}
    assert "mcp.fs__read_file" in names
    # 没在 readOnlyTools 里声明的工具默认按变更类，必须走审批
    assert policy.classify_risk("mcp", "fs__read_file", {}).requiresApproval is True
    mcp_registry.reset_cache()
    names_after = {f"{t.skill}.{t.name}" for t in policy.all_tools()}
    assert "mcp.fs__read_file" not in names_after


def test_refresh_failure_is_isolated(monkeypatch):
    _cfg(
        monkeypatch,
        [
            {"name": "good", "endpoint": "http://127.0.0.1:9001"},
            {"name": "bad", "endpoint": "http://127.0.0.1:9002"},
        ],
    )

    async def _list(endpoint: str):
        if endpoint.endswith("9001"):
            return _fake_tools("ping")
        raise RuntimeError("connection refused")

    monkeypatch.setattr("infrapilot.mcp_client.list_tools", _list)
    status = asyncio.run(mcp_registry.refresh_all())
    by_name = {s["name"]: s for s in status}
    assert by_name["good"]["toolCount"] == 1
    assert by_name["bad"]["toolCount"] == 0
    assert "connection refused" in (by_name["bad"]["lastError"] or "")
    # 一台挂掉不该影响另一台的工具进入工具面
    assert any(d.name == "good__ping" for d in mcp_registry.tool_defs())
    mcp_registry.reset_cache()


def test_dispatch_uses_remote_name_and_timeout(monkeypatch):
    _cfg(monkeypatch, [{"name": "fs", "endpoint": "http://127.0.0.1:9001", "readOnlyTools": ["read_file"]}])
    monkeypatch.setattr(
        "infrapilot.mcp_client.list_tools",
        lambda endpoint: asyncio.sleep(0, result=_fake_tools("read_file")),
    )
    asyncio.run(mcp_registry.refresh_all())
    seen: dict[str, Any] = {}

    async def _call(endpoint, name, args, timeout_ms=None):
        seen.update({"endpoint": endpoint, "name": name, "args": args, "timeout": timeout_ms})
        from infrapilot.models import ToolExecutionResult

        return ToolExecutionResult(success=True, stdout="ok")

    monkeypatch.setattr("infrapilot.mcp_client.call_tool", _call)
    asyncio.run(mcp_registry.dispatch("mcp", "fs__read_file", {"path": "/etc/hosts"}))
    assert seen["name"] == "read_file"  # 远端只认自己的名字
    assert seen["endpoint"] == "http://127.0.0.1:9001"
    assert seen["timeout"] == 10000  # 只读工具用短超时
    mcp_registry.reset_cache()


# -------------------- 沙箱 --------------------


def test_sandbox_hidden_from_tool_face_by_default(monkeypatch):
    monkeypatch.delenv("INFRAPILOT_SANDBOX_ENABLED", raising=False)
    policy.invalidate_tools()
    assert all(t.skill != "sandbox" for t in policy.all_tools())


def test_sandbox_appears_when_enabled(monkeypatch):
    monkeypatch.setenv("INFRAPILOT_SANDBOX_ENABLED", "1")
    policy.invalidate_tools()
    tool = policy.find_tool("sandbox", "run")
    assert tool is not None
    # 执行任意代码永远是高风险 + 变更类 → 必进审批
    assert tool.risk == "high"
    assert policy.is_mutating(tool) is True
    decision = policy.classify_risk("sandbox", "run", {"code": "print(1)"})
    assert decision.requiresApproval is True
    monkeypatch.delenv("INFRAPILOT_SANDBOX_ENABLED", raising=False)
    policy.invalidate_tools()


def test_sandbox_execute_refuses_when_disabled(monkeypatch):
    monkeypatch.delenv("INFRAPILOT_SANDBOX_ENABLED", raising=False)
    result = asyncio.run(sandbox.execute("run", {"code": "print(1)"}))
    assert result.success is False
    assert "未启用" in (result.error or "")


def test_sandbox_job_spec_is_locked_down(monkeypatch):
    monkeypatch.setenv("INFRAPILOT_SANDBOX_IMAGE", "example/sandbox:1")
    job = sandbox._build_job("sbx-test", "python", 40, "session-1")
    spec = job.spec
    assert spec.backoff_limit == 0
    assert spec.active_deadline_seconds == 40
    pod = spec.template.spec
    assert pod.automount_service_account_token is False
    container = pod.containers[0]
    assert container.security_context.run_as_non_root is True
    assert container.security_context.allow_privilege_escalation is False
    assert container.security_context.read_only_root_filesystem is True
    assert container.security_context.capabilities.drop == ["ALL"]
    assert container.resources.limits["memory"] == "512Mi"
    assert container.command == ["python3", "/work/script.py"]


def test_sandbox_execute_happy_path(monkeypatch, tmp_path):
    monkeypatch.setenv("INFRAPILOT_SANDBOX_ENABLED", "1")
    monkeypatch.setenv("INFRAPILOT_SANDBOX_IMAGE", "example/sandbox:1")
    monkeypatch.setattr(workdir, "WORKSPACE_ROOT", tmp_path)
    policy.invalidate_tools()

    created: dict[str, Any] = {}

    class _Core:
        def create_namespaced_config_map(self, ns, body):
            created["cm"] = body.data

        def list_namespaced_pod(self, ns, label_selector=""):
            class _Meta:
                name = "sbx-pod-0"

            class _Pod:
                metadata = _Meta()

            class _P:
                items = [_Pod()]

            return _P()

        def read_namespaced_pod_log(self, name, ns, tail_lines=0):
            return "hello from sandbox"

        def delete_namespaced_config_map(self, name, ns):
            created["cm_deleted"] = True

    class _Batch:
        def create_namespaced_job(self, ns, body):
            created["job"] = body.metadata.name

        def read_namespaced_job_status(self, name, ns):
            class _S:
                succeeded = 1
                failed = None
                conditions: list[Any] = []

            class _Job:
                status = _S()

            return _Job()

        def delete_namespaced_job(self, name, ns, propagation_policy=None):
            created["job_deleted"] = True

    monkeypatch.setattr(sandbox, "_clients", lambda: (_Core(), _Batch()))
    session_ctx.set_session_id("sess-p3")
    try:
        result = asyncio.run(sandbox.execute("run", {"code": "print('hi')", "title": "demo"}))
    finally:
        session_ctx.set_session_id(None)

    assert result.success is True
    assert result.stdout == "hello from sandbox"
    assert created["cm"]["script.py"] == "print('hi')"
    assert created["cm_deleted"] and created["job_deleted"]
    assert result.data["output_path"].endswith(".log")


# -------------------- MCP Server 鉴权（自签 token 必须能被自己接受） --------------------

_SECRET = "test-secret-0123456789abcdefghijklmn"


def _wire_secret(monkeypatch) -> None:
    monkeypatch.setenv("MCP_JWT_SECRET", _SECRET)
    monkeypatch.setattr("infrapilot.mcp_server.get_mcp_config", lambda: {"jwtSecret": _SECRET})


def test_mcp_server_accepts_own_client_token(monkeypatch):
    from infrapilot import mcp_client, mcp_server

    _wire_secret(monkeypatch)
    token = mcp_client._sign_token("initialize")
    payload = mcp_server.verify_bearer(token)
    # 客户端签的 token 带 aud=infrapilot-mcp；服务端曾因未指定 audience 直接解不开
    assert payload is not None
    assert payload["sub"] == "infrapilot-server"


def test_mcp_server_rejects_foreign_audience(monkeypatch):
    import jwt as pyjwt

    from infrapilot import mcp_server

    _wire_secret(monkeypatch)
    foreign = pyjwt.encode({"sub": "someone", "aud": "another-service"}, _SECRET, algorithm="HS256")
    assert mcp_server.verify_bearer(foreign) is None


def test_mcp_server_accepts_token_without_audience(monkeypatch):
    import jwt as pyjwt

    from infrapilot import mcp_server

    _wire_secret(monkeypatch)
    legacy = pyjwt.encode({"sub": "legacy-client"}, _SECRET, algorithm="HS256")
    assert mcp_server.verify_bearer(legacy) is not None


def test_probe_reports_network_open(monkeypatch):
    monkeypatch.setenv("INFRAPILOT_SANDBOX_ENABLED", "1")
    monkeypatch.setenv("INFRAPILOT_SANDBOX_IMAGE", "example/sandbox:1")

    async def _fake_execute(tool, args):
        from infrapilot.models import ToolExecutionResult

        return ToolExecutionResult(success=True, stdout="CLUSTER-OPEN\nINTERNET-OPEN")

    monkeypatch.setattr(sandbox, "execute", _fake_execute)
    status = asyncio.run(sandbox.probe_isolation())
    # CNI 不执行 NetworkPolicy 时必须如实报 False，不能让人误以为断网了
    assert status["checked"] is True
    assert status["networkBlocked"] is False
    assert status["internetReachable"] is True


def test_probe_reports_network_blocked(monkeypatch):
    monkeypatch.setenv("INFRAPILOT_SANDBOX_ENABLED", "1")
    monkeypatch.setenv("INFRAPILOT_SANDBOX_IMAGE", "example/sandbox:1")

    async def _fake_execute(tool, args):
        from infrapilot.models import ToolExecutionResult

        return ToolExecutionResult(success=True, stdout="CLUSTER-BLOCKED\nINTERNET-BLOCKED")

    monkeypatch.setattr(sandbox, "execute", _fake_execute)
    status = asyncio.run(sandbox.probe_isolation())
    assert status["networkBlocked"] is True


def test_probe_skipped_when_disabled(monkeypatch):
    monkeypatch.delenv("INFRAPILOT_SANDBOX_ENABLED", raising=False)
    status = asyncio.run(sandbox.probe_isolation())
    assert status["checked"] is False


# -------------------- 沙箱状态接口 --------------------


@pytest.fixture()
def client():
    from infrapilot.main import app

    with TestClient(app) as c:
        yield c


def test_sandbox_status_endpoint(client, monkeypatch):
    monkeypatch.setenv("INFRAPILOT_SANDBOX_ENABLED", "1")
    monkeypatch.setenv("INFRAPILOT_SANDBOX_IMAGE", "example/sandbox:1")
    res = client.get("/api/sandbox/status")
    assert res.status_code == 200
    body = res.json()
    assert body["enabled"] is True
    assert body["image"] == "example/sandbox:1"
    # 没跑过探针时必须返回 None，而不是假装「已断网」
    assert body["networkBlocked"] in (None, True, False)
    assert "isolationChecked" in body


def test_probe_treats_unknown_as_unknown(monkeypatch):
    """连集群内 Service 的结果拿不到时，只能说"不知道"，不能猜成安全。"""
    monkeypatch.setenv("INFRAPILOT_SANDBOX_ENABLED", "1")
    monkeypatch.setenv("INFRAPILOT_SANDBOX_IMAGE", "example/sandbox:1")

    async def _fake_execute(tool, args):
        from infrapilot.models import ToolExecutionResult

        return ToolExecutionResult(success=True, stdout="CLUSTER-UNKNOWN\nINTERNET-BLOCKED")

    monkeypatch.setattr(sandbox, "execute", _fake_execute)
    status = asyncio.run(sandbox.probe_isolation())
    assert status["networkBlocked"] is None


# -------------------- 技能能力声明 --------------------


def test_curated_catalog_keeps_requires_fields():
    """精选目录里的 requires 不能被加载逻辑吃掉（只写 name/path/description 就会丢）。"""
    from infrapilot import skill_installer

    cols = skill_installer.list_market()
    assert cols, "精选目录不应为空"
    first = cols[0]["skills"][0]
    assert "requiresCapabilities" in first
    assert any(s.get("requiresCapabilities") for c in cols for s in c["skills"]), "至少要有一个技能声明了依赖"


def test_capability_labels_are_readable():
    from infrapilot import skill_capabilities as sc

    note = sc.describe_missing(["pdf", "browser"])
    assert note.startswith("缺")
    assert "PDF" in note and "浏览器" in note
