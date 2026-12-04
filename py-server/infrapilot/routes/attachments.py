"""会话附件 API —— `/api/sessions/{session_id}/attachments`。

上传、列举、删除、下载。上传走 multipart，落盘在会话工作区 `uploads/`，
元数据存同目录 `.index.json`（见 `infrapilot/attachments.py`）。

大文件（单文件 500MB）一律流式：multipart 的 `UploadFile` 本身已经由
Starlette 溢写到临时文件，这里再按块转存一次，全程不把文件读成 bytes；
下载也走 `FileResponse`，否则 `read_bytes()` 会在内存里再摊开一整份副本。
"""

from __future__ import annotations

import asyncio
from typing import Any

from fastapi import APIRouter, File, HTTPException, UploadFile
from fastapi.responses import FileResponse

from .. import attachments, sessions

attachments_router = APIRouter()


def _ensure_session(session_id: str) -> None:
    if sessions.get_session(session_id) is None:
        raise HTTPException(status_code=404, detail="session not found")


@attachments_router.get("/sessions/{session_id}/attachments")
def list_attachments(session_id: str) -> dict[str, Any]:
    _ensure_session(session_id)
    items = [attachments.public(row) for row in attachments.list_for(session_id)]
    return {"attachments": items, "count": len(items)}


@attachments_router.post("/sessions/{session_id}/attachments")
async def upload_attachments(
    session_id: str,
    files: list[UploadFile] = File(default=[]),
) -> dict[str, Any]:
    _ensure_session(session_id)
    if not files:
        raise HTTPException(status_code=400, detail="没有收到文件（字段名必须是 files）")

    saved: list[dict[str, Any]] = []
    errors: list[dict[str, str]] = []
    budget = attachments.MAX_TOTAL_BYTES
    over_total = f"本轮附件合计超过 {attachments.human_bytes(attachments.MAX_TOTAL_BYTES)}，请分批上传"
    over_file = f"文件超过单文件上限 {attachments.human_bytes(attachments.MAX_FILE_BYTES)}"
    for upload in files:
        name = upload.filename or "file"
        # 单文件上限与本次剩余额度取小：两个上限都要生效
        limit = min(attachments.MAX_FILE_BYTES, budget)
        try:
            # 500MB 的转存是纯磁盘 I/O：丢到线程里，别把事件循环钉住
            meta = await asyncio.to_thread(
                attachments.save_stream,
                session_id,
                name,
                upload.file,
                limit=limit,
                over_limit=over_total if limit < attachments.MAX_FILE_BYTES else over_file,
            )
            budget -= int(meta.get("size") or 0)
            saved.append(attachments.public(meta))
        except attachments.AttachmentError as err:
            errors.append({"name": name, "error": str(err)})
        finally:
            await upload.close()

    # 全部失败才算请求失败，部分成功照常返回，让前端按文件显示错误
    if not saved and errors:
        raise HTTPException(status_code=400, detail=errors[0]["error"])
    return {"attachments": saved, "errors": errors}


@attachments_router.get("/sessions/{session_id}/attachments/{att_id}/download")
def download_attachment(session_id: str, att_id: str) -> FileResponse:
    _ensure_session(session_id)
    row = attachments.get(session_id, att_id)
    path = attachments.path_of(session_id, att_id)
    if row is None or path is None:
        raise HTTPException(status_code=404, detail="attachment not found")
    return FileResponse(
        path,
        media_type=row.get("mime") or "application/octet-stream",
        filename=row["name"],
    )


@attachments_router.delete("/sessions/{session_id}/attachments/{att_id}")
def delete_attachment(session_id: str, att_id: str) -> dict[str, Any]:
    _ensure_session(session_id)
    if not attachments.delete(session_id, att_id):
        raise HTTPException(status_code=404, detail="attachment not found")
    return {"ok": True}
