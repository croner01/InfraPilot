"""Skill 包管理 API —— 对应 `server/src/routes/skills.ts` 与 api.ts 的 drawio 端点。"""

from __future__ import annotations

import base64
import time
from pathlib import Path
from typing import Any, Optional

from fastapi import APIRouter, Body, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import Response

from ..skill_installer import (
    SkillInstallError,
    install_from_github,
    list_curated_skills,
    list_market,
    uninstall_skill,
)
from .. import skill_importer
from ..skill_packages import skill_store
from ..skills import drawio

skills_router = APIRouter()


def _list_skills_payload() -> list[dict[str, Any]]:
    skill_store.init()
    from .. import skill_capabilities

    payload: list[dict[str, Any]] = []
    for s in skill_store.list():
        caps = skill_capabilities.parse_requires_tools_line(s.frontmatter or {})
        missing = skill_capabilities.missing(caps)
        payload.append(
            {
                "name": s.name,
                "description": s.frontmatter.get("description"),
                "enabled": s.enabled,
                "references": s.references,
                "scripts": s.scripts,
                "assets": s.assets,
                "source": s.source,
                "version": s.version,
                # 已装技能也标依赖：装完才发现跑不动，比装之前更让人困惑
                "requiresCapabilities": caps,
                "missingCapabilities": [{"id": c, "label": skill_capabilities.label(c)} for c in missing],
                "missingNote": skill_capabilities.describe_missing(caps),
            }
        )
    return payload


# -------------------- Draw.io（先于 /{name} 注册，避免被动态段吞掉） --------------------


@skills_router.post("/drawio/generate")
async def drawio_generate(payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    body = payload or {}
    relations = body.get("log_relations")
    if not isinstance(relations, list) or not relations:
        raise HTTPException(status_code=400, detail="log_relations 不能为空数组")
    try:
        output_path = drawio.sanitize_diagram_path(f"{int(time.time() * 1000)}-flowchart.drawio")
        result = await drawio.execute(
            "generate_flowchart",
            {"log_relations": relations, "output_path": output_path, "title": body.get("title") or "日志关系流程图"},
        )
        if not result.success:
            raise HTTPException(status_code=500, detail=result.error or "生成失败")
        xml = Path(output_path).read_text(encoding="utf-8")
        return {"ok": True, "xml": xml, **(result.data or {})}
    except HTTPException:
        raise
    except Exception as err:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=str(err)) from err


@skills_router.post("/drawio/export")
async def drawio_export(payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    body = payload or {}
    input_path, fmt = body.get("input_path"), body.get("format")
    if not input_path or not fmt:
        raise HTTPException(status_code=400, detail="input_path 和 format 必填")
    if fmt not in ("png", "svg", "pdf"):
        raise HTTPException(status_code=400, detail="format 必须是 png/svg/pdf 之一")
    try:
        safe_input = drawio.sanitize_diagram_path(str(input_path))
        output_path = safe_input[:-len(".drawio")] + f".{fmt}" if safe_input.endswith(".drawio") else f"{safe_input}.{fmt}"
        result = await drawio.execute("export_diagram", {"input_path": safe_input, "output_path": output_path, "format": fmt})
        if not result.success:
            raise HTTPException(status_code=500, detail=result.error or "导出失败")
        data = base64.b64encode(Path(output_path).read_bytes()).decode("ascii")
        return {"ok": True, "output_path": output_path, "format": fmt, "data": data}
    except HTTPException:
        raise
    except Exception as err:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=str(err)) from err


@skills_router.get("/drawio/download")
def drawio_download(request: Request) -> Response:
    try:
        file_path = drawio.sanitize_diagram_path(request.query_params.get("path") or "")
        data = Path(file_path).read_bytes()
    except Exception as err:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=str(err)) from err
    ext = file_path.rsplit(".", 1)[-1].lower() if "." in file_path else ""
    mime = (
        "image/svg+xml"
        if ext == "svg"
        else "application/pdf"
        if ext == "pdf"
        else "application/xml"
        if ext == "drawio"
        else "image/png"
    )
    return Response(
        content=data,
        media_type=mime,
        headers={"Content-Disposition": f'attachment; filename="{Path(file_path).name}"'},
    )


# -------------------- Skill Packages --------------------


@skills_router.get("")
@skills_router.get("/")
def list_skills() -> dict[str, Any]:
    try:
        return {"skills": _list_skills_payload()}
    except Exception as err:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=str(err)) from err


@skills_router.get("/curated")
def curated_skills() -> dict[str, Any]:
    return {"skills": list_curated_skills()}


@skills_router.get("/market")
def skill_market() -> dict[str, Any]:
    """按集合分组的技能市场，附带每个技能的真实安装态。"""
    try:
        return {"collections": list_market()}
    except Exception as err:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=str(err)) from err


@skills_router.get("/capabilities")
def skill_capabilities_catalog() -> dict[str, Any]:
    """当前工具面支持哪些能力（技能依赖声明就用这套名字）。"""
    from .. import skill_capabilities

    return {"capabilities": skill_capabilities.catalog()}


@skills_router.post("/install")
def install_skill(payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    body = payload or {}
    if not body.get("repo") or not body.get("path"):
        raise HTTPException(status_code=400, detail="repo 与 path 必填")
    try:
        result = install_from_github(
            {
                "repo": str(body["repo"]),
                "path": str(body["path"]),
                "ref": str(body["ref"]) if body.get("ref") else None,
                "token": str(body["token"]) if body.get("token") else None,
            }
        )
        # names 可能有多个（整集合安装）；name 保留单装的第一个，兼容老调用方
        return {"ok": True, **result}
    except SkillInstallError as err:
        # 参数问题 400 / 重名 409 / 校验 422 / 环境与网络 5xx：别再把「镜像缺 git」报成 400
        raise HTTPException(status_code=err.status, detail=str(err)) from err
    except Exception as err:  # noqa: BLE001 - 未预期异常算服务端错误，不要伪装成参数错误
        raise HTTPException(status_code=500, detail=f"安装失败：{err}") from err


@skills_router.patch("/{name}")
def set_skill_enabled(name: str, payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    try:
        skill_store.set_enabled(name, bool((payload or {}).get("enabled")))
        return {"ok": True}
    except Exception as err:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=str(err)) from err


@skills_router.delete("/{name}")
def remove_skill(name: str) -> dict[str, Any]:
    try:
        uninstall_skill(name)
        return {"ok": True}
    except Exception as err:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=str(err)) from err


# -------------------- 本地技能：上传压缩包 / 手写新建 --------------------
#
# 与 /install（GitHub 稀疏克隆）并列的另一条入口：技能来源在用户机器上，
# 服务端只看得到压缩包本身。安全校验（zip slip / 软链 / 解压膨胀）全在
# skill_importer 里做，这里只负责收字节、控大小、把错误码翻成 HTTP。

_MAX_UPLOAD_BYTES = 20 * 1024 * 1024


@skills_router.post("/upload")
async def upload_skill_package(
    file: UploadFile = File(...),
    overwrite: bool = Form(False),
) -> dict[str, Any]:
    """上传 zip 技能包：单个技能或整集合，落盘后下一轮召回即可命中。"""
    raw = await file.read(_MAX_UPLOAD_BYTES + 1)
    if len(raw) > _MAX_UPLOAD_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"压缩包超过 {_MAX_UPLOAD_BYTES // 1024 // 1024}MB 上限：技能包是文本与小脚本，请检查是否夹带了大文件",
        )
    try:
        return skill_importer.import_archive(raw, file.filename or "upload.zip", overwrite=overwrite)
    except skill_importer.SkillImportError as err:
        raise HTTPException(status_code=err.status, detail=str(err)) from err
    except Exception as err:  # noqa: BLE001 - 未预期异常算服务端错误，别伪装成参数错误
        raise HTTPException(status_code=500, detail=f"导入失败：{err}") from err


@skills_router.post("/create")
def create_local_skill(payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    """手写新建：只需要名字、描述和正文，frontmatter 由服务端生成。"""
    body = payload or {}
    try:
        name = skill_importer.create_skill(
            str(body.get("name") or ""),
            str(body.get("description") or ""),
            str(body.get("content") or ""),
            overwrite=bool(body.get("overwrite")),
        )
        return {"ok": True, "name": name, "names": [name], "collection": False}
    except skill_importer.SkillImportError as err:
        raise HTTPException(status_code=err.status, detail=str(err)) from err
    except Exception as err:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=f"新建失败：{err}") from err


@skills_router.get("/{name}/detail")
def skill_package_detail(name: str) -> dict[str, Any]:
    """技能详情：SKILL.md 全文 + 文件清单，供界面预览与排查。"""
    try:
        return skill_importer.skill_detail(name)
    except skill_importer.SkillImportError as err:
        raise HTTPException(status_code=err.status, detail=str(err)) from err
    except Exception as err:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=str(err)) from err


@skills_router.put("/{name}/content")
def update_skill_md(name: str, payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    """改 SKILL.md 正文；references/scripts 等附件不动。"""
    try:
        updated = skill_importer.update_skill_content(name, str((payload or {}).get("content") or ""))
        return {"ok": True, "name": updated}
    except skill_importer.SkillImportError as err:
        raise HTTPException(status_code=err.status, detail=str(err)) from err
    except Exception as err:  # noqa: BLE001
        raise HTTPException(status_code=500, detail=str(err)) from err


# -------------------- Skill Factory（P1，先于 /{name} 之外的动态段注册） --------------------


@skills_router.get("/factory/sessions")
def factory_sessions() -> dict[str, Any]:
    from .. import skill_factory

    return {"sessions": skill_factory.list_candidate_sessions()}


@skills_router.post("/factory/generate")
async def factory_generate(payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    from .. import skill_factory

    session_id = str((payload or {}).get("sessionId") or "")
    if not session_id:
        raise HTTPException(status_code=400, detail="sessionId 必填")
    try:
        return {"ok": True, **await skill_factory.generate_draft(session_id)}
    except ValueError as err:
        raise HTTPException(status_code=404, detail=str(err)) from err


@skills_router.get("/factory/pending")
def factory_pending() -> dict[str, Any]:
    from .. import skill_factory

    return {"drafts": skill_factory.list_pending_drafts()}


@skills_router.post("/factory/approve")
def factory_approve(payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    from .. import skill_factory

    body = payload or {}
    name = str(body.get("name") or "")
    if not name:
        raise HTTPException(status_code=400, detail="name 必填")
    try:
        installed = skill_factory.approve_draft(name, body.get("content"))
        return {"ok": True, "name": installed}
    except ValueError as err:
        raise HTTPException(status_code=400, detail=str(err)) from err


@skills_router.post("/factory/reject")
def factory_reject(payload: dict[str, Any] = Body(default={})) -> dict[str, Any]:
    from .. import skill_factory

    name = str((payload or {}).get("name") or "")
    path = skill_factory.DRAFTS_DIR / f"{name}.md"
    if not path.exists():
        raise HTTPException(status_code=404, detail="draft not found")
    path.unlink()
    return {"ok": True}
