"""会话附件 API —— `/api/sessions/{session_id}/attachments`。

上传、列举、删除、下载。上传走 multipart，落盘在会话工作区 `uploads/`，
元数据存同目录 `.index.json`（见 `infrapilot/attachments.py`）。
"""

from __future__ import annotations

import urllib.parse
from typing import Any

from fastapi import APIRouter, File, HTTPException, UploadFile
from fastapi.responses import Response

from .. import attachments, sessions

attachments_router = APIRouter()

_READ_CHUNK = 1024 * 1024


def _ensure_session(session_id: str) -> None:
    if sessions.get_session(session_id) is None:
        raise HTTPException(status_code=404, detail="session not found")


async def _read_limited(file: UploadFile, limit: int, detail: str) -> bytes:
    """分块读到上限，避免一次性把超大文件读进内存。

    超限的说明由调用方给：单文件超限与本次合计超限要说清楚是哪一种，
    否则用户看到「超过 25MB」会去反复压缩一个本来就不该一次传的文件。
    """
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await file.read(_READ_CHUNK)
        if not chunk:
            break
        total += len(chunk)
        if total > limit:
            raise HTTPException(status_code=413, detail=detail)
        chunks.append(chunk)
    return b"".join(chunks)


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
    over_total = f"本轮附件合计超过 {attachments.MAX_TOTAL_BYTES // 1024 // 1024}MB，请分批上传"
    over_file = f"文件超过单文件上限 {attachments.MAX_FILE_BYTES // 1024 // 1024}MB"
    for upload in files:
        name = upload.filename or "file"
        # 单文件上限与本次剩余额度取小：两个上限都要生效
        limit = min(attachments.MAX_FILE_BYTES, budget)
        try:
            data = await _read_limited(
                upload, limit, over_total if limit < attachments.MAX_FILE_BYTES else over_file
            )
            meta = attachments.save(session_id, name, data)
            budget -= len(data)
            saved.append(attachments.public(meta))
        except HTTPException as err:
            errors.append({"name": name, "error": str(err.detail)})
        except attachments.AttachmentError as err:
            errors.append({"name": name, "error": str(err)})
        finally:
            await upload.close()

    # 全部失败才算请求失败，部分成功照常返回，让前端按文件显示错误
    if not saved and errors:
        raise HTTPException(status_code=400, detail=errors[0]["error"])
    return {"attachments": saved, "errors": errors}


@attachments_router.get("/sessions/{session_id}/attachments/{att_id}/download")
def download_attachment(session_id: str, att_id: str) -> Response:
    _ensure_session(session_id)
    row = attachments.get(session_id, att_id)
    path = attachments.path_of(session_id, att_id)
    if row is None or path is None:
        raise HTTPException(status_code=404, detail="attachment not found")
    name = row["name"]
    quoted = urllib.parse.quote(name)
    return Response(
        content=path.read_bytes(),
        media_type=row.get("mime") or "application/octet-stream",
        headers={
            "Content-Disposition": f"attachment; filename=\"{quoted}\"; filename*=UTF-8''{quoted}",
        },
    )


@attachments_router.delete("/sessions/{session_id}/attachments/{att_id}")
def delete_attachment(session_id: str, att_id: str) -> dict[str, Any]:
    _ensure_session(session_id)
    if not attachments.delete(session_id, att_id):
        raise HTTPException(status_code=404, detail="attachment not found")
    return {"ok": True}
