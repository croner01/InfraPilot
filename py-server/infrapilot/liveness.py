"""会话活体判定：区分「在跑」「在等人」「已死但状态没收敛」。

背景：线上出现过状态永远停在 `executing` 的僵尸会话——轮次其实早就结束了
（达到最大迭代次数，且兜底结论请求被网关 400 拒绝），只是没人把终态写回去。
前端只能靠「多久没输出」猜，猜不出「卡在哪」。

这里把判断集中一处：
- `live`：内存里是否真有 asyncio 任务；
- `idleSeconds`：距最后一条事件多久（没有事件则退回 updatedAt）；
- `stalled`：状态仍算「执行中」、却没有活动任务、且静默超过阈值。
"""

from __future__ import annotations

import os
from datetime import datetime, timezone
from typing import Any, Optional

from . import sessions


def stall_seconds() -> int:
    try:
        return max(30, int(os.environ.get("INFRAPILOT_STALL_SECONDS", "180")))
    except (TypeError, ValueError):
        return 180


def _seconds_since(iso: Optional[str]) -> int:
    if not iso:
        return 0
    try:
        moment = datetime.fromisoformat(iso.replace("Z", "+00:00"))
    except ValueError:
        return 0
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return max(0, int((datetime.now(timezone.utc) - moment).total_seconds()))


def describe(
    *,
    session_id: str,
    status: str,
    updated_at: Optional[str],
    last_event_at: Optional[str] = None,
    last_event_type: Optional[str] = None,
) -> dict[str, Any]:
    live = sessions.has_active_turn(session_id)
    anchor = last_event_at or updated_at
    idle = _seconds_since(anchor)
    # 等审批时没有活动任务、也没有新事件都是正常的（阻塞在人，不是卡死）
    can_stall = status in sessions.RUNNING_STATUSES and status != "awaiting_approval"
    return {
        "live": live,
        "lastEventAt": last_event_at,
        "lastEventType": last_event_type,
        "idleSeconds": idle,
        "stalled": bool(can_stall and not live and idle >= stall_seconds()),
    }
