"""会话工作区路径解析（P1）。

所有文件类工具（`workspace.*` / `documents.*`）的唯一入口，保证：

1. 每个会话一个根目录：`data/workspace/<session_id>/`；
2. 只接受**相对路径**，拒绝 `..`、绝对路径、Windows 盘符，`realpath` 之后必须仍在会话目录内
   （防软链接穿越）；
3. 单文件与目录总量都有上限，避免一次写入把持久卷撑满。

这里只做路径与配额的裁决，不做具体渲染 —— 渲染在 skills/documents.py。
"""

from __future__ import annotations

import re
from pathlib import Path, PurePosixPath

from .settings import DATA_DIR
from .session_ctx import current_session_id

WORKSPACE_ROOT = (DATA_DIR / "workspace").resolve()

MAX_FILE_BYTES = 2 * 1024 * 1024  # 单文件 2MB：文档类产出足够，防止误写大文件
MAX_TOTAL_BYTES = 50 * 1024 * 1024  # 单会话 50MB

# 附件目录不计入工作区配额：它有自己的上限（单文件 500MB / 单会话 2GB，见 attachments.py）。
# 一起算的话，传一个 500MB 抓包之后所有工具写入都会报「工作区已满」。
QUOTA_EXEMPT_DIRS = ("uploads",)

_SAFE_ID = re.compile(r"[^A-Za-z0-9._-]")


class WorkspaceError(ValueError):
    """路径不合法 / 越界 / 配额超限 —— 工具层统一转成 success=False。"""


def _under(path: Path, root: Path) -> bool:
    return path == root or root in path.parents


def require_session_id(session_id: str | None = None) -> str:
    """当前会话 id；没有会话上下文时直接报错，而不是默默写到公共目录。"""
    sid = session_id or current_session_id()
    if not sid:
        raise WorkspaceError("缺少会话上下文，无法确定工作区（该工具只在会话内可用）")
    return sid


def session_dir(session_id: str | None = None) -> Path:
    sid = require_session_id(session_id)
    safe = _SAFE_ID.sub("_", sid).strip("._-") or "session"
    root = (WORKSPACE_ROOT / safe).resolve()
    if not _under(root, WORKSPACE_ROOT):
        raise WorkspaceError(f"会话工作区越界: {sid}")
    root.mkdir(parents=True, exist_ok=True)
    return root


def resolve_in(session_id: str | None, rel_path: str) -> Path:
    """把相对路径解析为会话工作区内的绝对路径；任何越界都抛 WorkspaceError。"""
    raw = (rel_path or "").strip().replace("\\", "/")
    if not raw:
        raise WorkspaceError("path 不能为空")
    if raw.startswith("~"):
        raise WorkspaceError("不支持 ~ 展开，请使用工作区内的相对路径")
    if raw.startswith("/") or re.match(r"^[A-Za-z]:", raw):
        raise WorkspaceError(f"只接受相对路径（相对于会话工作区），收到: {rel_path}")

    root = session_dir(session_id)
    parts = PurePosixPath(raw).parts
    if any(part == ".." for part in parts):
        raise WorkspaceError(f"路径不允许包含 '..': {rel_path}")
    if any(part in ("", ".") for part in parts):
        parts = tuple(p for p in parts if p not in ("", "."))
    if not parts:
        raise WorkspaceError("path 不能为空")

    target = (root / PurePosixPath(*parts)).resolve()
    if not _under(target, root):
        raise WorkspaceError(f"路径越出会话工作区: {rel_path}")
    if target == root:
        raise WorkspaceError("path 必须指向文件，不能是工作区根目录")
    return target


def display_path(path: Path, root: Path | None = None) -> str:
    """返回给模型/前端看的相对路径（相对会话工作区，绝对路径容易让模型下次直接拼死路径）。"""
    base = root or WORKSPACE_ROOT
    try:
        return str(path.relative_to(base))
    except ValueError:
        return str(path)


def dir_usage(root: Path, *, exclude: tuple[str, ...] = QUOTA_EXEMPT_DIRS) -> int:
    total = 0
    for item in root.rglob("*"):
        try:
            if not item.is_file():
                continue
            parts = item.relative_to(root).parts
            if parts and parts[0] in exclude:
                continue
            total += item.stat().st_size
        except OSError:
            continue
    return total


def ensure_capacity(root: Path, incoming_bytes: int, *, replacing: Path | None = None) -> None:
    """写入前的配额检查；覆盖已有文件时把旧体积扣掉，避免重复导出被自己顶住。"""
    if incoming_bytes > MAX_FILE_BYTES:
        raise WorkspaceError(
            f"单个文件超过上限 {MAX_FILE_BYTES // 1024}KB（本次 {incoming_bytes // 1024}KB），请拆分成多个文件"
        )
    used = dir_usage(root)
    if replacing is not None:
        try:
            if replacing.is_file():
                used -= replacing.stat().st_size
        except OSError:
            pass
    if used + incoming_bytes > MAX_TOTAL_BYTES:
        raise WorkspaceError(
            f"会话工作区已用 {used // 1024 // 1024}MB，超过上限 {MAX_TOTAL_BYTES // 1024 // 1024}MB"
        )
