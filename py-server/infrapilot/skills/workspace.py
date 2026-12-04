"""Workspace Skill（P1）—— 会话级文件读写。

让 Agent 能把结果落成文件（Markdown / CSV / JSON / 脚本片段 …），产物经 artifacts 自动登记后
可在「会话产物」里下载。根目录恒定是 `data/workspace/<session_id>/`，不存在"写到任意路径"的口子。

风险级别：写 = low + `mutating`（正常模式免审批，只读锁定下拒绝）；读 = readonly。
"""

from __future__ import annotations

import time
from typing import Any

from .. import workdir
from ..models import ToolDef, ToolExecutionResult

TOOLS: list[ToolDef] = [
    ToolDef(
        name="write_text",
        skill="workspace",
        risk="low",
        mutating=True,
        description=(
            "把文本写入本会话工作区的文件（相对路径，如 report.md、data/rows.csv）。"
            "适合保存 Markdown、CSV、JSON、配置片段等中间或最终结果；写完后该文件会出现在会话产物中可下载。"
        ),
        parameters={
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "工作区内的相对路径，如 report.md 或 out/summary.csv"},
                "content": {"type": "string", "description": "文件内容（UTF-8 文本）"},
                "mode": {
                    "type": "string",
                    "enum": ["overwrite", "append"],
                    "description": "写入方式，默认 overwrite",
                },
            },
            "required": ["path", "content"],
            "additionalProperties": False,
        },
    ),
    ToolDef(
        name="read_text",
        skill="workspace",
        risk="readonly",
        description="读取本会话工作区内某个文本文件的内容（相对路径）。",
        parameters={
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "工作区内的相对路径"},
                "max_chars": {"type": "number", "description": "最多返回的字符数，默认 20000"},
            },
            "required": ["path"],
            "additionalProperties": False,
        },
    ),
    ToolDef(
        name="list_files",
        skill="workspace",
        risk="readonly",
        description="列出本会话工作区里已生成的文件（相对路径、大小、修改时间）。",
        parameters={"type": "object", "properties": {}, "additionalProperties": False},
    ),
]

_READ_MAX_CHARS = 20000
_READ_HARD_CAP = 200_000


async def execute(tool: str, args: dict[str, Any]) -> ToolExecutionResult:
    started = time.time()

    def done(success: bool, data: Any = None, error: str | None = None) -> ToolExecutionResult:
        return ToolExecutionResult(
            success=success, data=data, error=error, durationMs=int((time.time() - started) * 1000)
        )

    try:
        if tool == "write_text":
            return _write_text(args, done)
        if tool == "read_text":
            return _read_text(args, done)
        if tool == "list_files":
            return _list_files(done)
    except workdir.WorkspaceError as err:
        return done(False, error=str(err))
    except OSError as err:
        return done(False, error=f"文件操作失败: {err}")
    return done(False, error=f"未知的workspace工具: {tool}")


def _write_text(args: dict[str, Any], done) -> ToolExecutionResult:  # type: ignore[no-untyped-def]
    path = str(args.get("path") or "")
    content = args.get("content")
    if not isinstance(content, str):
        return done(False, error="content 必须是字符串")
    append = str(args.get("mode") or "overwrite").lower() == "append"

    target = workdir.resolve_in(None, path)
    root = workdir.session_dir()
    payload = content.encode("utf-8")
    workdir.ensure_capacity(root, len(payload), replacing=None if append else target)

    target.parent.mkdir(parents=True, exist_ok=True)
    if append and target.is_file():
        with target.open("a", encoding="utf-8") as fh:
            fh.write(content)
    else:
        target.write_text(content, encoding="utf-8")

    size = target.stat().st_size
    return done(
        True,
        {
            "output_path": str(target),
            "path": workdir.display_path(target, root),
            "workdir": str(root),
            "bytes": size,
            "lines": content.count("\n") + (1 if content and not content.endswith("\n") else 0),
            "mode": "append" if append else "overwrite",
        },
    )


def _read_text(args: dict[str, Any], done) -> ToolExecutionResult:  # type: ignore[no-untyped-def]
    target = workdir.resolve_in(None, str(args.get("path") or ""))
    root = workdir.session_dir()
    if not target.is_file():
        return done(False, error=f"文件不存在: {args.get('path')}")
    try:
        limit = int(args.get("max_chars") or _READ_MAX_CHARS)
    except (TypeError, ValueError):
        limit = _READ_MAX_CHARS
    limit = max(1, min(limit, _READ_HARD_CAP))

    text = target.read_text(encoding="utf-8", errors="replace")
    truncated = len(text) > limit
    return done(
        True,
        {
            "path": workdir.display_path(target, root),
            "content": text[:limit],
            "truncated": truncated,
            "bytes": target.stat().st_size,
        },
    )


def _list_files(done) -> ToolExecutionResult:  # type: ignore[no-untyped-def]
    root = workdir.session_dir()
    files: list[dict[str, Any]] = []
    for item in sorted(root.rglob("*")):
        if not item.is_file():
            continue
        try:
            stat = item.stat()
        except OSError:
            continue
        files.append(
            {
                "path": workdir.display_path(item, root),
                "bytes": stat.st_size,
                "modifiedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(stat.st_mtime)),
            }
        )
    return done(
        True,
        {
            "files": files,
            "count": len(files),
            "workdir": str(root),
            "totalBytes": workdir.dir_usage(root),
        },
    )
