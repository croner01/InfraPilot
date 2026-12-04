"""MCP 服务器接入 —— 把外部 MCP Server 的工具并进本产品工具面。

设计取舍：
- **工具名必须合法**：OpenAI 兼容网关只接受 `^[a-zA-Z0-9_-]{1,64}$`，所以不能用
  `mcp:fs` 这种带冒号的技能名。统一挂在 `mcp` 技能下，工具名写成 `<server>__<remote>`，
  对外 id 即 `mcp__fs__read_file`；runner 的 `parse_fn_name` 按第一个 `__` 切分，
  正好得到 (skill="mcp", tool="fs__read_file")。
- **默认要审批**：第三方服务器的工具默认 risk=high、mutating=True，一律走人工审批。
  运维确实需要免审批的只读工具时，在服务器配置里列进 `readOnlyTools` 显式降级。
- **发现失败不影响主链路**：拉不到工具清单就记 lastError，工具面退化为内置工具，
  不抛异常、不阻塞启动。
- **工具清单是运行期数据**：`policy.all_tools()` 惰性构建，刷新后调 `invalidate_tools()`
  让下一次风险判定立刻看到新工具。

配置来源（后者优先）：
1. 环境变量 `INFRAPILOT_MCP_SERVERS`，JSON 数组；
2. 运行时配置 `runtime-config.json` 的 `mcpServers`（设置页可改，落盘持久）。

单个服务器条目：
    {"name": "fs", "endpoint": "http://10.0.0.8:8930", "enabled": true,
     "readOnlyTools": ["read_file", "list_dir"], "description": "文件系统 MCP"}
"""

from __future__ import annotations

import json
import os
import re
from typing import Any, Optional

from . import mcp_client
from .models import ToolDef, ToolExecutionResult

DEFAULT_TIMEOUT_MS = mcp_client.DEFAULT_TIMEOUT_MS
MUTATION_TIMEOUT_MS = mcp_client.MUTATION_TIMEOUT_MS

_MAX_NAME = 64
_NAME_SAFE = re.compile(r"[^a-zA-Z0-9_-]+")
# 一个服务器最多并进来多少个工具：几十个工具足以把提示词撑爆，且召回也选不中
_MAX_TOOLS_PER_SERVER = 40

# 发现缓存：tool id -> 元信息（远端名字、endpoint、是否只读）
_TOOLS: dict[str, dict[str, Any]] = {}
# 每台服务器的发现状态（供设置页显示「拉到了几个工具 / 上次为什么失败」）
_SERVERS_STATE: dict[str, dict[str, Any]] = {}


def _sanitize(raw: str, fallback: str = "tool") -> str:
    cleaned = _NAME_SAFE.sub("_", str(raw or "").strip()).strip("_")
    return cleaned[:_MAX_NAME] or fallback


def get_servers() -> list[dict[str, Any]]:
    """当前生效的 MCP 服务器清单（运行时配置优先于环境变量）。"""
    servers: list[dict[str, Any]] = []
    raw = os.environ.get("INFRAPILOT_MCP_SERVERS")
    if raw:
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, list):
                servers = [s for s in parsed if isinstance(s, dict)]
        except ValueError:
            servers = []
    try:
        from . import config_store

        runtime = config_store.get_mcp_servers()
        if runtime:
            servers = runtime
    except Exception:  # noqa: BLE001 - 配置不可读时用环境变量兜底
        pass

    normalized: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in servers:
        name = _sanitize(item.get("name") or "", "")
        endpoint = str(item.get("endpoint") or "").strip()
        if not name or not endpoint or name in seen:
            continue
        seen.add(name)
        read_only = item.get("readOnlyTools") or []
        normalized.append(
            {
                "name": name,
                "endpoint": endpoint,
                "enabled": bool(item.get("enabled", True)),
                "description": str(item.get("description") or ""),
                "readOnlyTools": [_sanitize(t) for t in read_only if str(t).strip()],
            }
        )
    return normalized


def set_servers(servers: list[dict[str, Any]]) -> None:
    """写入运行时配置（设置页用）。写入后需要调用 refresh_all 才会生效。"""
    from . import config_store

    config_store.set_mcp_servers(servers)


def _tool_id(server: str, remote: str) -> str:
    return f"{_sanitize(server)}__{_sanitize(remote)}"[:_MAX_NAME]


def _schema_of(raw: dict[str, Any]) -> dict[str, Any]:
    schema = raw.get("inputSchema") or raw.get("input_schema") or {}
    if not isinstance(schema, dict) or schema.get("type") != "object":
        return {"type": "object", "properties": {}}
    return schema


def tool_defs() -> list[ToolDef]:
    """把已发现的 MCP 工具转成 ToolDef。未刷新过时返回空列表（不影响内置工具）。"""
    defs: list[ToolDef] = []
    for tool_id, meta in _TOOLS.items():
        read_only = bool(meta.get("readOnly"))
        defs.append(
            ToolDef(
                name=tool_id,
                skill="mcp",
                risk="readonly" if read_only else "high",
                mutating=not read_only,
                description=(
                    f"[MCP {meta['server']}] {meta.get('description') or '远端 MCP 工具'}"
                    f"（外部系统，{'只读' if read_only else '变更类，需人工审批'}）"
                ),
                parameters=_schema_of(meta.get("schema") or {}),
            )
        )
    return defs


def _public_server(item: dict[str, Any]) -> dict[str, Any]:
    state = _SERVERS_STATE.get(item["name"]) or {}
    return {
        **item,
        "toolCount": int(state.get("toolCount") or 0),
        "lastError": state.get("lastError"),
        "lastRefreshAt": state.get("lastRefreshAt"),
        "tools": state.get("tools") or [],
    }


def status() -> list[dict[str, Any]]:
    return [_public_server(s) for s in get_servers()]


async def refresh_all() -> list[dict[str, Any]]:
    """重新发现所有启用的服务器。失败只记录，不抛异常。"""
    from .util import now_iso

    global _TOOLS
    servers = get_servers()
    discovered: dict[str, dict[str, Any]] = {}

    for server in servers:
        name = server["name"]
        if not server["enabled"]:
            _SERVERS_STATE[name] = {"toolCount": 0, "lastError": None, "tools": [], "lastRefreshAt": now_iso()}
            continue
        try:
            raw_tools = await mcp_client.list_tools(server["endpoint"])
        except Exception as err:  # noqa: BLE001 - 单台失败不影响其它服务器
            _SERVERS_STATE[name] = {
                "toolCount": 0,
                "lastError": str(err),
                "tools": [],
                "lastRefreshAt": now_iso(),
            }
            continue

        names: list[str] = []
        for raw in raw_tools[:_MAX_TOOLS_PER_SERVER]:
            if not isinstance(raw, dict):
                continue
            remote = str(raw.get("name") or "").strip()
            if not remote:
                continue
            tool_id = _tool_id(name, remote)
            if tool_id in discovered:  # 两台服务器撞名时保留先来的
                continue
            discovered[tool_id] = {
                "server": name,
                "remote": remote,
                "endpoint": server["endpoint"],
                "readOnly": remote in server["readOnlyTools"],
                "description": str(raw.get("description") or ""),
                "schema": _schema_of(raw),
            }
            names.append(tool_id)
        _SERVERS_STATE[name] = {
            "toolCount": len(names),
            "lastError": None,
            "tools": names,
            "lastRefreshAt": now_iso(),
        }

    _TOOLS = discovered
    try:
        from . import policy

        policy.invalidate_tools()
    except Exception:  # noqa: BLE001
        pass
    return status()


def reset_cache() -> None:
    """测试与「清空配置」用：丢掉已发现的工具与状态。"""
    global _TOOLS
    _TOOLS = {}
    _SERVERS_STATE.clear()
    try:
        from . import policy

        policy.invalidate_tools()
    except Exception:  # noqa: BLE001
        pass


async def dispatch(skill: str, tool: str, args: dict[str, Any]) -> ToolExecutionResult:
    if skill != "mcp":
        return ToolExecutionResult(success=False, error=f"未知skill: {skill}", durationMs=0)
    meta = _TOOLS.get(tool)
    if meta is None:
        return ToolExecutionResult(
            success=False,
            error=f"MCP 工具未发现: {tool}（服务器可能已下线，请刷新 MCP 服务器清单）",
            durationMs=0,
        )
    # 显式给超时：远端工具名是它自己的名字（可能不带 `skill__tool` 结构），
    # 交给 mcp_client 反推风险等级会猜错；这里按发现时记录的读写属性直接定。
    timeout_ms = DEFAULT_TIMEOUT_MS if meta.get("readOnly") else MUTATION_TIMEOUT_MS
    return await mcp_client.call_tool(meta["endpoint"], meta["remote"], args, timeout_ms=timeout_ms)


__all__ = [
    "dispatch",
    "get_servers",
    "refresh_all",
    "reset_cache",
    "set_servers",
    "status",
    "tool_defs",
]
