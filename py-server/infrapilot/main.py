"""FastAPI 应用入口 —— 对应 `server/src/index.ts`。"""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from . import db, sessions, settings
from .bus import bus
from .routes.api import api_router
from .routes.config import config_router
from .routes.datasources import data_sources_router
from .routes.skills import skills_router
from .routes.usage import usage_router
from .routes.auth import auth_router
from .routes.schedules import schedules_router
from .routes.mcp import mcp_router
from .routes.eval import eval_router
from .routes.artifacts import artifacts_router
from .routes.attachments import attachments_router
from .routes.a2a import a2a_router, well_known_router
from . import auth, scheduler, log_shipper, mcp_registry, skill_packages


@asynccontextmanager
async def lifespan(app: FastAPI):
    db.init_db()
    auth.ensure_seed_users()
    # 技能目录在持久卷上（/app/data/skills），新镜像自带的内置技能需要补进去；
    # 已存在的目录不动，免得覆盖用户改过的内容。
    try:
        seeded = skill_packages.seed_bundled_skills()
        if seeded:
            print(f"[main] 已从镜像补齐 {seeded} 个内置技能")
    except Exception as err:  # noqa: BLE001 - 补齐失败不影响已有技能
        print(f"[main] 内置技能补齐失败: {err}")
    # 存量数据修复：旧版本中断/拒绝审批时没清 pendingToolCalls，导致顶栏「待审批」
    # 永远掉不下来。这种事只能启动时按不变量扫一遍（幂等，修好就是 0）。
    try:
        fixed = sessions.repair_stale_pending_calls()
        if fixed:
            print(f"[main] 已清理 {fixed} 个终态会话的残留待审批")
    except Exception as err:  # noqa: BLE001 - 修复失败不应阻断启动
        print(f"[main] 残留待审批清理失败: {err}")
    # 进程重启会杀掉所有正在跑的轮次，内存里的活动任务随之消失；
    # 启动时先扫一遍，把「状态还在跑但没人跑」的会话收敛掉。
    try:
        await scheduler.sweep_stalled_sessions()
    except Exception as err:  # noqa: BLE001 - 启动清扫失败不应阻断服务
        print(f"[main] 启动停滞清扫失败: {err}")
    if scheduler.enabled():
        scheduler.scheduler.start()
    # 外部 MCP 服务器：启动时拉一次工具清单并进工具面。超时/失败只记日志，
    # 不能让「某台 MCP 挂了」变成「整个服务起不来」。
    try:
        mcp_servers = await asyncio.wait_for(mcp_registry.refresh_all(), timeout=20)
        tool_total = sum(int(s.get("toolCount") or 0) for s in mcp_servers)
        if tool_total:
            print(f"[main] 已接入 {len(mcp_servers)} 个 MCP 服务器，共 {tool_total} 个工具")
        for item in mcp_servers:
            if item.get("lastError"):
                print(f"[main] MCP {item['name']} 发现失败: {item['lastError']}")
        if any(item.get("lastError") for item in mcp_servers):
            # 启动阶段 uvicorn 还没开始监听，指向本机（自连）或刚起的 sidecar 会连不上，
            # 这类失败是时序问题而不是配置错误 —— 等端口起来后补一次。
            async def _retry_mcp() -> None:
                await asyncio.sleep(5)
                try:
                    again = await asyncio.wait_for(mcp_registry.refresh_all(), timeout=20)
                    ok = sum(int(s.get("toolCount") or 0) for s in again)
                    print(f"[main] MCP 重试完成，共 {ok} 个工具")
                except Exception as err:  # noqa: BLE001
                    print(f"[main] MCP 重试失败: {err}")

            asyncio.create_task(_retry_mcp())
    except Exception as err:  # noqa: BLE001 - MCP 不可用不影响内置能力
        print(f"[main] MCP 工具发现失败: {err}")
    # 沙箱隔离实测：NetworkPolicy 是否被执行取决于 CNI，启动后真跑一次才知道。
    # 放后台跑，避免拖慢启动；测出来不能出网才敢在文档里写「断网」。
    try:
        from .skills import sandbox as _sandbox

        if _sandbox.is_enabled():
            async def _probe_sandbox_isolation() -> None:
                status = await _sandbox.probe_isolation()
                if status.get("networkBlocked") is True:
                    print("[main] 沙箱网络隔离生效：外网连接被拒绝")
                elif status.get("networkBlocked") is False:
                    print(
                        "[main] 警告：沙箱可以访问外网（所在集群 CNI 未执行 NetworkPolicy）。"
                        "沙箱仍无集群凭据且资源受限，但请勿把不可信代码交给它执行。"
                    )
                else:
                    print(f"[main] 沙箱隔离状态未知: {status.get('error')}")

            asyncio.create_task(_probe_sandbox_isolation())
    except Exception as err:  # noqa: BLE001 - 探针失败不影响启动
        print(f"[main] 沙箱隔离探针启动失败: {err}")
    if log_shipper.enabled():
        # 真实 Pod 日志 -> OpenSearch 采集管道（移植自 Node 版 logShipper）
        await log_shipper.start()
    try:
        yield
    finally:
        await scheduler.scheduler.stop()
        await log_shipper.stop()


app = FastAPI(title="InfraPilot Server (Python)", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(api_router, prefix="/api")
app.include_router(config_router, prefix="/api/config")
app.include_router(data_sources_router, prefix="/api/data-sources")
app.include_router(skills_router, prefix="/api/skills")
app.include_router(usage_router, prefix="/api/usage")
app.include_router(auth_router, prefix="/api/auth")
app.include_router(schedules_router, prefix="/api/schedules")
app.include_router(mcp_router, prefix="/api/mcp")
app.include_router(eval_router, prefix="/api/eval")
app.include_router(artifacts_router, prefix="/api/artifacts")
app.include_router(attachments_router, prefix="/api")
app.include_router(a2a_router, prefix="/api/a2a")
app.include_router(well_known_router)


# MCP 端点使用独立的 MCP JWT（见 mcp_server.verify_bearer），不走 /api 的登录鉴权
_AUTH_WHITELIST = ("/health", "/api/auth/login", "/api/mcp")


@app.middleware("http")
async def _optional_auth_middleware(request: Request, call_next):
    # 默认不强制鉴权（与既有前端契约兼容）；INFRAPILOT_REQUIRE_AUTH=1 时开启
    if auth.require_auth_enabled() and request.url.path.startswith("/api") and not request.url.path.startswith(_AUTH_WHITELIST):
        if not auth.user_from_request(request):
            return JSONResponse(status_code=401, content={"error": "未认证"})
    return await call_next(request)


@app.exception_handler(StarletteHTTPException)
async def _http_exception_handler(request: Request, exc: StarletteHTTPException) -> JSONResponse:
    # 与 Node/Express 版保持一致：错误体统一为 {"error": "..."}（而非 FastAPI 默认的 detail）
    return JSONResponse(status_code=exc.status_code, content={"error": exc.detail})


@app.get("/health")
def health() -> dict[str, Any]:
    return {"ok": True, "service": "infrapilot-server"}


async def _ws_sender(websocket: WebSocket, queue: "asyncio.Queue[dict[str, Any]]") -> None:
    while True:
        event = await queue.get()
        await websocket.send_json(event)


@app.websocket("/ws")
async def ws_endpoint(websocket: WebSocket, sessionId: str | None = None) -> None:
    await websocket.accept()
    if not sessionId:
        await websocket.close(code=4000, reason="sessionId required")
        return

    loop = asyncio.get_running_loop()
    sid, queue = bus.subscribe(loop, sessionId)
    sender = asyncio.create_task(_ws_sender(websocket, queue))
    receiver = asyncio.create_task(websocket.receive_text())
    try:
        done, pending = await asyncio.wait({sender, receiver}, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
    except WebSocketDisconnect:
        pass
    finally:
        bus.unsubscribe(sid)
        sender.cancel()
        receiver.cancel()
