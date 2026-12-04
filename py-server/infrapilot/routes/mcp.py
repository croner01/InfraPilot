"""MCP Server HTTP 端点（P2）—— `POST /api/mcp`。

JSON-RPC 2.0（Model Context Protocol）。鉴权独立于 `/api/auth`：
使用 `MCP_JWT_SECRET` / runtime-config `mcp.jwtSecret` 签发的 HS256 JWT；
未配置 secret 时放开（本地开发）。
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Body, Header, HTTPException, Request
from fastapi.responses import JSONResponse

from .. import mcp_server

mcp_router = APIRouter()


def _bearer(authorization: str | None) -> str | None:
    if not authorization:
        return None
    value = authorization.strip()
    if value.lower().startswith("bearer "):
        return value[7:].strip()
    return value


@mcp_router.get("")
def mcp_info() -> dict[str, Any]:
    return {
        "ok": True,
        "protocolVersion": mcp_server.PROTOCOL_VERSION,
        "serverInfo": mcp_server.SERVER_INFO,
        "transport": "http-jsonrpc",
        "toolCount": len(mcp_server.list_tools()),
    }


@mcp_router.post("")
async def mcp_endpoint(
    request: Request,
    payload: Any = Body(default=None),
    authorization: str | None = Header(default=None),
) -> JSONResponse:
    if mcp_server.verify_bearer(_bearer(authorization)) is None:
        return JSONResponse(status_code=401, content={"error": "未认证"})
    headers = request.headers
    allow_write = mcp_server.allow_write_default() or headers.get("x-infrapilot-allow-write") == "1"
    response = await mcp_server.handle_payload(payload, allow_write=allow_write)
    if response is None:
        return JSONResponse(status_code=202, content={"ok": True})
    return JSONResponse(content=response)


# -------------------- 作为「客户端」接入的外部 MCP 服务器 --------------------
# 上面是「本产品对外提供 MCP Server」，这里是反方向：把外部 MCP Server 的工具
# 并进本产品的工具面。两件事共用一个前缀，路径上加 /servers 区分。


@mcp_router.get("/servers")
def list_mcp_servers() -> dict[str, Any]:
    from .. import mcp_registry

    return {"servers": mcp_registry.status()}


@mcp_router.put("/servers")
async def update_mcp_servers(payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    from .. import mcp_registry

    servers = (payload or {}).get("servers")
    if not isinstance(servers, list):
        raise HTTPException(status_code=400, detail="servers 要写成数组")
    mcp_registry.set_servers(servers)
    # 改完立刻重新发现：让用户在同一屏就能看到「拉到几个工具 / 为什么连不上」
    return {"ok": True, "servers": await mcp_registry.refresh_all()}


@mcp_router.post("/servers/refresh")
async def refresh_mcp_servers() -> dict[str, Any]:
    from .. import mcp_registry

    return {"ok": True, "servers": await mcp_registry.refresh_all()}
