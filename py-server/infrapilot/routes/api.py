"""REST API — 对应 `server/src/routes/api.ts`。

所有路径与响应体字段均与 Node 版保持一致，前端无需改动。
"""

from __future__ import annotations

import json
import asyncio
import time
from typing import Any, Optional

from fastapi import APIRouter, Body, HTTPException, Request

from .. import artifacts, attachments, db, demo, knowledge, memory, sessions
from ..util import new_id, now_iso
from ..models import KnowledgeCaseInput
from ..skill_packages import MAX_SKILLS_PER_TURN, skill_store
from ..orchestrator import resume_agent_turn, start_agent_turn
from ..skills import elk as elk_skill
from ..skills import k8s as k8s_skill

api_router = APIRouter()


def _validated_pinned_skills(raw: Any) -> list[str]:
    """校验会话显式指定的技能。

    指定技能的语义是「本轮只用这些」：写进一个拼错或不存在的名字等于静默失效，
    等到拼提示词时才发现技能没了，最坏情况是模型拿不到领域方法论还照常回答。
    所以在入口就拒绝，并按单轮上限截断长度。
    """
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise HTTPException(status_code=400, detail="skills 必须是字符串数组")
    requested = [str(item).strip() for item in raw if str(item).strip()]
    unique = list(dict.fromkeys(requested))
    if len(unique) > MAX_SKILLS_PER_TURN:
        raise HTTPException(status_code=400, detail=f"最多指定 {MAX_SKILLS_PER_TURN} 个技能")
    skill_store.init()
    missing = [name for name in unique if skill_store.get(name) is None]
    if missing:
        raise HTTPException(status_code=400, detail=f"技能未安装：{', '.join(missing)}")
    return unique


@api_router.get("/sessions")
def list_sessions() -> list[dict[str, Any]]:
    from .. import liveness

    rows = sessions.list_session_summaries()
    for row in rows:
        # 前端按 camelCase 读；列表也要带 lastError，否则「已关闭」的会话无法解释原因
        row["lastError"] = row.pop("last_error", None)
        # turn_started 只是活体判定的输入，不往外暴露；缺列时按「已开过轮次」保守处理
        turn_started = bool(row.pop("turn_started", True))
        row.update(
            liveness.describe(
                session_id=row["id"],
                status=row["status"],
                updated_at=row.get("updated_at"),
                last_event_at=row.get("last_event_at"),
                last_event_type=row.get("last_event_type"),
                has_turn=turn_started,
            )
        )
    return rows


@api_router.post("/sessions")
def create_session(request: Request, payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    from .. import auth as auth_mod

    body = payload or {}
    title = body.get("title") or sessions.DEFAULT_SESSION_TITLE
    subject = body.get("subject") or None
    pinned = _validated_pinned_skills(body.get("skills"))
    user = auth_mod.user_from_request(request)
    created = sessions.create_session(
        title, user_id=user["id"] if user else None, subject=subject
    )
    if pinned:
        sessions.update_session(created.id, lambda s: setattr(s, "pinnedSkills", pinned))
        created = sessions.get_session(created.id) or created
    return created.model_dump()


@api_router.get("/sessions/{session_id}")
def get_session(session_id: str) -> dict[str, Any]:
    from .. import db, liveness

    session = sessions.get_session(session_id)
    if session is None:
        raise HTTPException(status_code=404, detail="not found")
    payload = session.model_dump()
    last = db.last_timeline_event(session_id) or {}
    payload.update(
        liveness.describe(
            session_id=session_id,
            status=session.status,
            updated_at=session.updatedAt,
            last_event_at=last.get("timestamp"),
            last_event_type=last.get("type"),
        )
    )
    return payload


@api_router.get("/sessions/{session_id}/audit")
def get_session_audit(session_id: str) -> list[dict[str, Any]]:
    return db.list_audit_by_session(session_id)


@api_router.get("/sessions/{session_id}/events")
def get_session_events(session_id: str) -> list[dict[str, Any]]:
    rows = db.list_timeline_events(session_id)
    return [
        {
            "id": row["id"],
            "sessionId": row["session_id"],
            "type": row["type"],
            "timestamp": row["timestamp"],
            "payload": db.parse_json(row["payload"], None),
        }
        for row in rows
    ]


@api_router.patch("/sessions/{session_id}")
def patch_session(session_id: str, payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    if sessions.get_session(session_id) is None:
        raise HTTPException(status_code=404, detail="session not found")
    title = (payload or {}).get("title")
    if title is not None:
        sessions.update_session_title(session_id, title)
    return {"ok": True, "session": sessions.get_session(session_id).model_dump()}  # type: ignore[union-attr]


@api_router.delete("/sessions/{session_id}")
def delete_session(session_id: str) -> dict[str, Any]:
    if not sessions.delete_session(session_id):
        raise HTTPException(status_code=404, detail="session not found")
    return {"ok": True}


@api_router.post("/sessions/{session_id}/cancel")
async def cancel_session(session_id: str) -> dict[str, Any]:
    """中断执行：停掉进行中的 Agent 轮次并把会话置为已关闭（幂等，可重复调用）。

    这是前端「停止执行」按钮与 A2A `tasks/cancel` 共用的后端能力：
    - 有活动轮次时立即 `task.cancel()`，LLM 流式请求/工具等待会当场抛出并收尾；
    - 停在等待审批等无活动轮次的场景，只收尾状态并作废未决审批。
    """
    session = sessions.get_session(session_id)
    if session is None:
        raise HTTPException(status_code=404, detail="session not found")

    if session.status not in sessions.RUNNING_STATUSES:
        return {"ok": True, "interrupted": False, "changed": False, "session": session.model_dump()}

    interrupted = sessions.request_cancel(session_id)
    # 未决审批随中断一起作废，避免取消后审批卡仍能恢复执行。
    # 注意顺序：先收集审批 id（terminate_session 会清空 pendingToolCalls），再收尾状态。
    pending_approval_ids = [
        approval_id
        for approval_id in (
            getattr(p, "approvalId", None) for p in list(session.pendingToolCalls)
        )
        if approval_id
    ]
    for approval_id in pending_approval_ids:
        approval = db.get_approval(approval_id)
        if approval and approval["decision"] == "pending":
            db.decide_approval(approval_id, "rejected", "session-canceled")
    sessions.terminate_session(session_id)
    if interrupted:
        # 活动轮次会由 orchestrator 的收尾逻辑广播 canceled/done；这里不重复发事件
        pass
    else:
        sessions.emit_event(session_id, "status", {"status": "canceled", "message": "用户中断执行"})
        sessions.emit_event(session_id, "done", {})
    return {
        "ok": True,
        "interrupted": interrupted,
        "changed": True,
        "session": sessions.get_session(session_id).model_dump(),  # type: ignore[union-attr]
    }


@api_router.get("/sessions/{session_id}/artifacts")
def list_session_artifacts(session_id: str) -> dict[str, Any]:
    return {"artifacts": artifacts.list_for_session(session_id)}


@api_router.get("/sessions/{session_id}/allowlist")
def get_session_allowlist(session_id: str) -> dict[str, Any]:
    return {"allowlist": db.list_allowlist(session_id)}


@api_router.post("/sessions/{session_id}/allowlist")
def add_session_allowlist(
    session_id: str, request: Request, payload: dict[str, Any] = Body(default={})
) -> dict[str, Any]:
    """会话级免审批白名单：仅允许 medium 风险工具，其余仍走人工审批。"""
    from .. import auth as auth_mod
    from ..policy import find_tool

    body = payload or {}
    skill = str(body.get("skill") or "").strip()
    tool = str(body.get("tool") or "").strip()
    if not skill or not tool:
        raise HTTPException(status_code=400, detail="skill and tool are required")
    definition = find_tool(skill, tool)
    if definition is None:
        raise HTTPException(status_code=400, detail="未注册的工具,拒绝加入白名单")
    if definition.risk != "medium":
        raise HTTPException(status_code=400, detail="仅 medium 风险工具支持会话免审批白名单")
    if sessions.get_session(session_id) is None:
        raise HTTPException(status_code=404, detail="session not found")
    user = auth_mod.user_from_request(request)
    db.upsert_allowlist(session_id, skill, tool, user["username"] if user else None)
    return {"ok": True, "allowlist": db.list_allowlist(session_id)}


@api_router.post("/sessions/{session_id}/policy")
def update_session_policy(session_id: str, payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    """会话级执行策略：审批力度、变更权限、模型覆盖。

    只允许显式声明的取值：策略是安全边界，写进任意字符串等于把边界交给客户端。
    """
    session = sessions.get_session(session_id)
    if session is None:
        raise HTTPException(status_code=404, detail="session not found")

    body = payload or {}
    policy = session.policy.model_copy()
    if "approvalMode" in body:
        mode = str(body.get("approvalMode") or "")
        if mode not in ("confirm", "auto", "strict"):
            raise HTTPException(status_code=400, detail="approvalMode 只能是 confirm / auto / strict")
        policy.approvalMode = mode  # type: ignore[assignment]
    if "scope" in body:
        scope = str(body.get("scope") or "")
        if scope not in ("allow", "readonly"):
            raise HTTPException(status_code=400, detail="scope 只能是 allow / readonly")
        policy.scope = scope  # type: ignore[assignment]
    if "taskMode" in body:
        # 任务模式只影响提示词选择，不影响安全边界；仍按白名单收，避免前端写入无意义值
        task_mode = str(body.get("taskMode") or "")
        if task_mode not in ("auto", "diagnosis", "general"):
            raise HTTPException(status_code=400, detail="taskMode 只能是 auto / diagnosis / general")
        policy.taskMode = task_mode  # type: ignore[assignment]
    if "model" in body:
        from .. import config_store

        model = str(body.get("model") or "").strip() or None
        if model and model not in config_store.known_model_ids():
            raise HTTPException(status_code=400, detail=f"未在已启用 Provider 中找到模型 {model}")
        policy.model = model

    # skills 单独走 pinnedSkills（不在 SessionPolicy 里）：它是「本轮注入哪些技能」，
    # 不是安全边界；用存在性校验兜住拼错的名字，用空数组表达「恢复自动匹配」。
    pinned_skills: Optional[list[str]] = None
    if "skills" in body:
        pinned_skills = _validated_pinned_skills(body.get("skills"))

    def _apply(target: Any) -> None:
        target.policy = policy
        if pinned_skills is not None:
            target.pinnedSkills = list(pinned_skills)

    sessions.update_session(session_id, _apply)
    sessions.emit_event(session_id, "policy_update", policy.model_dump())
    if pinned_skills is not None:
        sessions.emit_event(session_id, "skills_update", {"pinnedSkills": pinned_skills})
    current = sessions.get_session(session_id)
    return {
        "ok": True,
        "policy": policy.model_dump(),
        "pinnedSkills": list(current.pinnedSkills) if current else [],
        "session": current.model_dump() if current else None,
    }


@api_router.delete("/sessions/{session_id}/allowlist/{skill}/{tool}")
def remove_session_allowlist(session_id: str, skill: str, tool: str) -> dict[str, Any]:
    db.delete_allowlist(session_id, skill, tool)
    return {"ok": True, "allowlist": db.list_allowlist(session_id)}


def _public_alert(row: dict[str, Any]) -> dict[str, Any]:
    """alerts 表行 → 前端 Alert（camelCase）；GET 与 PATCH 共用同一响应形状。"""
    item: dict[str, Any] = {
        "id": row["id"],
        "severity": row["severity"],
        "title": row["title"],
        "source": row["source"],
        "service": row["service"],
        "status": row["status"],
        "startedAt": row["started_at"],
    }
    if row.get("session_id"):
        item["sessionId"] = row["session_id"]
    # 告警中心扩展字段（webhook 接入后返回，前端可选渲染）
    for src, dst in (
        ("source_type", "sourceType"),
        ("fingerprint", "fingerprint"),
        ("count", "count"),
        ("ack_at", "ackAt"),
        ("resolved_at", "resolvedAt"),
    ):
        if row.get(src) is not None:
            item[dst] = row[src]
    if row.get("labels"):
        item["labels"] = db.parse_json(row["labels"], {})
    if row.get("annotations"):
        item["annotations"] = db.parse_json(row["annotations"], {})
    return item


@api_router.get("/alerts")
def get_alerts(request: Request) -> dict[str, Any]:
    status = request.query_params.get("status")
    severity = request.query_params.get("severity")
    rows = db.list_alerts(status=status, severity=severity)
    return {"alerts": [_public_alert(row) for row in rows]}


@api_router.post("/alerts/sync")
async def sync_alerts() -> dict[str, Any]:
    """把 Prometheus 当前 firing 告警同步进本地表，让告警列表展示真实数据。"""
    from .. import alerts_ingest

    return await asyncio.to_thread(alerts_ingest.sync_prometheus_alerts)


@api_router.get("/health/services")
async def get_service_health() -> dict[str, Any]:
    """服务健康总览：真实 Prometheus(kube-state-metrics) 聚合，替代前端写死的 demo。"""
    from .. import service_health

    return await asyncio.to_thread(service_health.collect_service_health)


@api_router.patch("/alerts/{alert_id}")
def patch_alert(alert_id: str, payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    if db.get_alert(alert_id) is None:
        raise HTTPException(status_code=404, detail="alert not found")
    body = payload or {}
    fields: dict[str, Any] = {}
    if body.get("status") is not None:
        fields["status"] = str(body["status"])
        if body["status"] == "acknowledged":
            fields["ack_at"] = now_iso()
        elif body["status"] == "resolved":
            fields["resolved_at"] = now_iso()
    if body.get("sessionId") is not None:
        fields["session_id"] = body["sessionId"]
    return {"ok": True, "alert": _public_alert(db.update_alert(alert_id, fields))}  # type: ignore[arg-type]


@api_router.post("/webhooks/alertmanager")
async def alertmanager_webhook(payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    from .. import alerts_ingest

    return alerts_ingest.ingest_alertmanager(payload or {})


# -------------------- Demo 场景控制(真实K8s集群) --------------------


@api_router.get("/demo/pod-state")
async def get_demo_pod_state() -> dict[str, Any]:
    try:
        state = await demo.get_real_pod_state()
        return state or {
            "podName": "order-api",
            "namespace": "order-service",
            "status": "NotFound",
            "restartCount": 0,
            "resources": {"limitsMemoryMb": 0},
            "events": [],
            "currentRssMb": 0,
        }
    except Exception as err:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=f"查询真实K8s集群失败: {err}") from err


@api_router.post("/demo/restart-scenario")
async def restart_scenario() -> dict[str, Any]:
    try:
        await demo.reset_real_demo_scenario(200)
        return {"ok": True}
    except Exception as err:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=f"重置真实K8s场景失败: {err}") from err


# -------------------- 通用 K8s Pod 上下文 --------------------


@api_router.get("/k8s/pods")
async def list_pods(request: Request) -> dict[str, Any]:
    namespace = request.query_params.get("namespace")
    abnormal_only = request.query_params.get("abnormalOnly") == "true"
    try:
        pods = await k8s_skill.list_pods(namespace)
        if abnormal_only:
            pods = [p for p in pods if k8s_skill.is_abnormal_pod(p)]
        return {"pods": pods}
    except Exception as err:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=f"查询 Pod 列表失败: {err}") from err


@api_router.get("/k8s/pods/{namespace}/{name}")
async def get_pod_detail(namespace: str, name: str) -> dict[str, Any]:
    try:
        pod, events = await asyncio.gather(
            k8s_skill.read_pod(namespace, name),
            k8s_skill.list_events_for_pod(namespace, name),
        )
        if pod is None:
            raise HTTPException(status_code=404, detail="pod not found")
        return {"pod": pod, "events": events}
    except HTTPException:
        raise
    except Exception as err:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=f"查询 Pod 详情失败: {err}") from err


# -------------------- 日志检索（数据源工作台 / 对象上下文） --------------------


@api_router.get("/objects/{namespace}/{name}/logs")
async def get_object_logs(namespace: str, name: str, request: Request) -> dict[str, Any]:
    since = request.query_params.get("since")
    level = request.query_params.get("level")
    limit = request.query_params.get("limit")
    result = await elk_skill.execute(
        "search_logs",
        {
            "namespace": namespace,
            "service": name,
            "level": level,
            "limit": int(limit) if limit else 50,
            "since": since,
        },
    )
    if not result.success:
        raise HTTPException(status_code=500, detail=result.error or "日志查询失败")
    raw = ((result.data or {}).get("logs") or []) if isinstance(result.data, dict) else []
    return {
        "logs": [
            {
                "timestamp": str(log.get("@timestamp") or ""),
                "level": str(log.get("level") or "INFO"),
                "message": str(log.get("message") or ""),
            }
            for log in raw
        ]
    }


@api_router.post("/elk/search")
async def elk_search(payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    body = payload or {}
    result = await elk_skill.execute(
        "search_logs",
        {
            "namespace": body.get("namespace") or None,
            "index_prefix": body.get("index_prefix") or None,
            "service": body.get("service") or None,
            "level": body.get("level") or None,
            "keyword": body.get("keyword") or None,
            "limit": int(body["limit"]) if body.get("limit") else 50,
            "since": body.get("since") or None,
        },
    )
    if not result.success:
        return {"ok": False, "error": result.error or "日志查询失败"}
    return {"ok": True, "data": result.data}


# 同会话同内容短时间重复提交（回车+点发送、客户端重试）只应产生一轮：
# 单纯靠前端禁用按钮不可靠，服务端按 (session, message, 窗口) 做幂等。
_recent_posts: dict[str, tuple[str, float]] = {}
_DEDUP_WINDOW_SECONDS = 5.0


def _is_duplicate_post(session_id: str, message: str) -> bool:
    now = time.time()
    last = _recent_posts.get(session_id)
    if last and last[0] == message and now - last[1] <= _DEDUP_WINDOW_SECONDS:
        return True
    _recent_posts[session_id] = (message, now)
    return False


@api_router.post("/sessions/{session_id}/messages")
async def post_message(session_id: str, payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    body = payload or {}
    message = str(body.get("message") or "").strip()
    if sessions.get_session(session_id) is None:
        raise HTTPException(status_code=404, detail="session not found")

    raw_ids = body.get("attachments") or []
    if not isinstance(raw_ids, list):
        raise HTTPException(status_code=400, detail="attachments 必须是附件 id 数组")
    wanted = [str(i) for i in raw_ids]
    metas = [m for m in (attachments.get(session_id, i) for i in wanted) if m]
    if len(metas) != len(set(wanted)):
        # 附件被别的标签页删掉、或工作区被清空：直接拒绝，别让模型对着不存在的文件分析
        raise HTTPException(status_code=400, detail="有附件不存在或已被删除，请刷新后重试")

    if not message and not metas:
        raise HTTPException(status_code=400, detail="message required")

    # 只传文件不打字也要能发；给一句可读诉求，避免模型面对空消息自由发挥
    if not message:
        names = "、".join(m["name"] for m in metas[:3])
        message = f"请查看我上传的附件：{names}"

    # 幂等键带上附件 id：同一句话配不同附件不是重复提交
    signature = message if not metas else f"{message}\n#attachments:{','.join(m['id'] for m in metas)}"
    if _is_duplicate_post(session_id, signature):
        # 幂等：重复提交不再广播 user_message、也不再起新轮次
        return {"accepted": True, "duplicate": True}

    # 摘录要在返回前算完：丢进后台任务里，解析失败就成了静默失联，用户只会看到转圈
    try:
        # 解析 500MB 抓包是几秒级的 CPU 活，放线程里算，别把事件循环卡住
        attachment_context = (
            await asyncio.to_thread(attachments.build_context, session_id, [m["id"] for m in metas])
            if metas
            else ""
        )
    except Exception as err:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=f"附件解析失败：{err}") from err

    # 首个问题即会话命名：占位标题按用户消息替换，避免所有会话都叫「新的故障排查会话」
    sessions.maybe_auto_title(session_id, message)
    sessions.emit_event(
        session_id,
        "user_message",
        {"message": message, "role": "user", "attachments": attachments.event_payload(metas)},
    )
    asyncio.create_task(_safe_start_turn(session_id, message, attachment_context))
    return {"accepted": True, "attachments": attachments.event_payload(metas)}


async def _safe_start_turn(session_id: str, message: str, attachment_context: str = "") -> None:
    try:
        await start_agent_turn(session_id, message, attachment_context)
    except Exception as err:  # noqa: BLE001
        print(f"[agent error] {err}")


@api_router.post("/approvals/{approval_id}/decide")
async def decide_approval(approval_id: str, payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    body = payload or {}
    approved = bool(body.get("approved"))
    approved_by = body.get("approvedBy") or "demo-user"

    outcome = db.cast_approval_vote(approval_id, approved_by, approved)
    if outcome.get("missing"):
        raise HTTPException(status_code=404, detail="审批记录不存在")

    approval = db.get_approval(approval_id)
    if approval is None:
        raise HTTPException(status_code=404, detail="审批记录不存在")

    if outcome.get("expired") or outcome.get("decision") == "expired":
        # 审批已过有效期：明确告知前端「超时」而不是笼统的「已拒绝」
        return {"ok": False, "resumed": False, "pending": False, "decision": "expired", "expired": True}

    if outcome.get("alreadyDecided"):
        # 重复点击 / 第二位审批人在决策已生效后才提交：不重复广播、不重复触发恢复
        return {"ok": True, "resumed": False, "pending": False, "decision": outcome["decision"], "duplicate": True}

    # 票型广播：双人审批时第一名审批人提交后卡片要能实时显示「1/2」，而不必刷新会话
    sessions.emit_event(
        approval["session_id"],
        "approval_vote",
        {
            "approvalId": approval_id,
            "decision": outcome["decision"],
            "approvedBy": approved_by,
            "approvedVotes": outcome["approvedVotes"],
            "requiredApprovals": outcome["required"],
            "voters": outcome["voters"],
        },
    )

    if outcome["decision"] == "pending":
        # 票数未凑齐：审批记录保持 pending，会话继续停在 awaiting_approval，等待下一位审批人
        return {
            "ok": True,
            "resumed": False,
            "pending": True,
            "approvedVotes": outcome["approvedVotes"],
            "requiredApprovals": outcome["required"],
            "voters": outcome["voters"],
        }

    if outcome["decision"] == "approved":
        target = sessions.get_session(approval["session_id"])
        if target is None or target.status not in sessions.RUNNING_STATUSES:
            # 会话已被中断/关闭：审批不再触发恢复执行
            db.decide_approval(approval_id, "rejected", "session-canceled")
            # 会话已是终态，但可能还残留着这条待审批 —— 一并收干净，顶栏才不会继续计数
            sessions.settle_rejected_approval(
                approval["session_id"], approval_id, "session-canceled", "会话已结束，审批自动作废"
            )
            return {"ok": True, "resumed": False, "pending": False, "decision": "rejected"}
        asyncio.create_task(_safe_resume(approval["session_id"], approval_id))
        return {"ok": True, "resumed": True, "pending": False, "decision": "approved"}

    # 一票否决：操作不会执行，也没有可恢复的轮次 —— 会话当场收敛到终态。
    # 只把 approvals.decision 改成 rejected 是不够的：会话会永远停在 awaiting_approval，
    # 未决调用还会被顶栏一直算成「待审批」，点进去也没有任何反应。
    sessions.settle_rejected_approval(approval["session_id"], approval_id, approved_by)
    return {"ok": True, "resumed": False, "pending": False, "decision": "rejected"}


async def _safe_resume(session_id: str, approval_id: str) -> None:
    try:
        await resume_agent_turn(session_id, approval_id)
    except Exception as err:  # noqa: BLE001
        print(f"[resume error] {err}")


# -------------------- Knowledge 案例管理 --------------------


@api_router.get("/knowledge/cases")
def list_knowledge_cases() -> dict[str, Any]:
    return {"cases": knowledge.list_knowledge_cases()}


@api_router.get("/knowledge/cases/{case_id}")
def get_knowledge_case(case_id: str) -> dict[str, Any]:
    case = knowledge.get_knowledge_case(case_id)
    if case is None:
        raise HTTPException(status_code=404, detail="case not found")
    return case


@api_router.delete("/knowledge/cases/{case_id}")
def delete_knowledge_case(case_id: str) -> dict[str, Any]:
    if not knowledge.delete_knowledge_case(case_id):
        raise HTTPException(status_code=404, detail="case not found")
    return {"ok": True}


@api_router.get("/knowledge/search")
def search_knowledge_cases(request: Request) -> dict[str, Any]:
    query = request.query_params.get("query") or ""
    problem_type = request.query_params.get("problem_type")
    service_name = request.query_params.get("service_name")
    limit = request.query_params.get("limit")
    results = knowledge.search_knowledge_cases(
        query,
        problem_type=problem_type,
        service_name=service_name,
        limit=int(limit) if limit else 10,
    )
    return {"results": results}


@api_router.post("/knowledge/cases")
def add_knowledge_case(payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    body = payload or {}
    if not body.get("title") or not body.get("summary") or not body.get("rootCauses"):
        raise HTTPException(status_code=400, detail="title, summary and rootCauses are required")
    case = knowledge.add_knowledge_case(KnowledgeCaseInput.model_validate(body))
    return {"ok": True, "case": case}


# -------------------- Cross-Session Memories --------------------


@api_router.get("/memories")
def list_memories() -> dict[str, Any]:
    memory.init_memory_store()
    return {"memories": memory.list_memories()}


@api_router.delete("/memories/{memory_id}")
def delete_memory(memory_id: str) -> dict[str, Any]:
    memory.delete_memory(memory_id)
    return {"ok": True}


# -------------------- 服务拓扑（P1，纯 K8s API 聚合） --------------------


@api_router.get("/topology")
async def get_topology(request: Request) -> dict[str, Any]:
    from .. import topology as topology_mod

    namespace = request.query_params.get("namespace")
    limit = request.query_params.get("limit")
    try:
        return await topology_mod.discover(namespace, int(limit) if limit and limit.isdigit() else 200)
    except Exception as err:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=f"拓扑发现失败: {err}") from err


@api_router.get("/sandbox/status")
def sandbox_status() -> dict[str, Any]:
    """代码沙箱的运行状态与隔离实测结果。

    前端/运维用它回答「沙箱开着吗、真的断网吗」——不能只看配置，
    NetworkPolicy 写了但 CNI 不执行的情况是真实存在的。
    """
    from ..skills import sandbox as sandbox_skill

    isolation = sandbox_skill.isolation_status()
    return {
        "enabled": sandbox_skill.is_enabled(),
        "image": sandbox_skill._image() or None,
        "namespace": sandbox_skill._namespace(),
        "limits": dict(zip(("cpu", "memory"), sandbox_skill._limits())),
        "networkBlocked": isolation.get("networkBlocked"),
        "isolationChecked": isolation.get("checked"),
        "isolationCheckedAt": isolation.get("checkedAt"),
        "isolationError": isolation.get("error"),
        "isolationStdout": isolation.get("stdout"),
    }


@api_router.post("/sandbox/probe")
async def sandbox_probe() -> dict[str, Any]:
    """重新实测隔离（运维用）：不必重启服务就能确认策略这次到底有没有生效。"""
    from ..skills import sandbox as sandbox_skill

    return await sandbox_skill.probe_isolation()
