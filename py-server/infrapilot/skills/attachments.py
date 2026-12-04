"""Attachments Skill —— 让 Agent 读用户上传的附件。

为什么单独开一个 skill 而不是复用 `workspace.read_text`：
1. `read_text` 只认 UTF-8 文本，读 .docx/.xlsx/.pcap 会得到乱码或空；
2. 附件需要「按类型抽取」和「分页」，还需要把抓包统计这类结构化结果直接给模型；
3. 权限面不同：这里只读本会话 `uploads/` 下登记过的文件，不接受任意路径。

风险级别全部 readonly：读附件不改状态，不该进审批。
"""

from __future__ import annotations

import time
from typing import Any

from .. import attachments, workdir
from ..models import ToolDef, ToolExecutionResult

TOOLS: list[ToolDef] = [
    ToolDef(
        name="list",
        skill="attachments",
        risk="readonly",
        description=(
            "列出本会话用户上传的附件（名称、类型、大小、工作区路径）。"
            "不确定用户传了什么、或要确认文件名时先调这个。"
        ),
        parameters={"type": "object", "properties": {}, "additionalProperties": False},
    ),
    ToolDef(
        name="read",
        skill="attachments",
        risk="readonly",
        description=(
            "读取用户上传附件的正文，支持分页。"
            "文本/文档/PDF 用 mode=text 按字符翻页；csv/xlsx 用 mode=rows 按行翻页；"
            "pcap/pcapng 用 mode=capture 拿统计（协议分布、Top 会话/端口、TCP 标志、异常信号）。"
            "只能读本会话已上传的附件。"
        ),
        parameters={
            "type": "object",
            "properties": {
                "name": {
                    "type": "string",
                    "description": "附件名（可用 attachments.list 查），也接受附件 id",
                },
                "mode": {
                    "type": "string",
                    "enum": ["text", "rows", "capture"],
                    "description": "读取方式：text 按字符、rows 按表格行、capture 取抓包统计",
                },
                "offset": {
                    "type": "integer",
                    "description": "起始位置（text 为字符偏移，rows 为行号），默认 0",
                },
                "limit": {
                    "type": "integer",
                    "description": "本次读取量：text 为字符数（默认 6000），rows 为行数（默认 50），capture 为 Top N（默认 10）",
                },
            },
            "required": ["name"],
            "additionalProperties": False,
        },
    ),
]


async def execute(tool: str, args: dict[str, Any]) -> ToolExecutionResult:
    started = time.time()

    def done(success: bool, data: Any = None, error: str | None = None) -> ToolExecutionResult:
        return ToolExecutionResult(
            success=success, data=data, error=error, durationMs=int((time.time() - started) * 1000)
        )

    try:
        session_id = workdir.require_session_id()
        if tool == "list":
            return _list(session_id, done)
        if tool == "read":
            return _read(session_id, args, done)
    except workdir.WorkspaceError as err:
        return done(False, error=str(err))
    except attachments.AttachmentError as err:
        return done(False, error=str(err))
    except OSError as err:
        return done(False, error=f"读取附件失败: {err}")
    return done(False, error=f"未知的attachments工具: {tool}")


def _list(session_id: str, done) -> ToolExecutionResult:  # type: ignore[no-untyped-def]
    rows = attachments.list_for(session_id)
    if not rows:
        return done(True, {"files": [], "count": 0, "hint": "本会话还没有用户上传的附件"})
    return done(
        True,
        {
            "files": [attachments.public(row) for row in rows],
            "count": len(rows),
        },
    )


def _read(session_id: str, args: dict[str, Any], done) -> ToolExecutionResult:  # type: ignore[no-untyped-def]
    name = str(args.get("name") or "").strip()
    if not name:
        return done(False, error="name 不能为空（先用 attachments.list 查附件名）")

    meta = attachments.find_by_name(session_id, name)
    if meta is None:
        available = "、".join(r["name"] for r in attachments.list_for(session_id)) or "（无）"
        return done(False, error=f"找不到附件 {name}。本会话已有：{available}")

    mode = str(args.get("mode") or "text").lower()
    if mode not in ("text", "rows", "capture"):
        return done(False, error=f"不支持的 mode: {mode}（可用 text / rows / capture）")

    try:
        offset = int(args.get("offset") or 0)
    except (TypeError, ValueError):
        offset = 0

    default_limit = 50 if mode == "rows" else 10 if mode == "capture" else 6000
    try:
        limit = int(args.get("limit") or default_limit)
    except (TypeError, ValueError):
        limit = default_limit

    result = attachments.read_chunk(session_id, meta, mode=mode, offset=offset, limit=limit)
    return done(True, result)
