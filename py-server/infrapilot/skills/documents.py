"""Documents Skill（P1）—— 把 Markdown 渲染成交付文件（.md / .docx）。

只做「文本 → 文件」，不接受外部图片/链接抓取，也不落任意路径：产物一律写进会话工作区
（`data/workspace/<session_id>/`），由 artifacts 自动登记，前端「会话产物」可直接下载。

docx 用 python-docx 生成，解析的是 Markdown 的一个实用子集：
标题 H1-H6、段落、有序/无序列表（含一级缩进）、表格、围栏代码块、引用块、分割线，
以及行内的 **粗体** / *斜体* / `代码` / [链接](url)。
"""

from __future__ import annotations

import re
import time
from pathlib import Path
from typing import Any

from .. import workdir
from ..models import ToolDef, ToolExecutionResult

MAX_CONTENT_CHARS = 400_000  # 约 400KB 文本；再大就要求拆分，避免一次性渲染拖死进程

TOOLS: list[ToolDef] = [
    ToolDef(
        name="render_docx",
        skill="documents",
        risk="low",
        mutating=True,
        description=(
            "把 Markdown 渲染成 Word 文档（.docx）并保存到本会话工作区，生成后可在会话产物中下载。"
            "支持标题、段落、列表、表格、代码块。适合把报告/方案/周报/复盘导出成 Word 交付。"
        ),
        parameters={
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "工作区内的输出相对路径，如 运维周报.docx（缺后缀会自动补 .docx）"},
                "markdown": {"type": "string", "description": "Markdown 正文"},
                "title": {"type": "string", "description": "可选，文档标题（作为首行大标题，正文里的 H1 仍保留）"},
            },
            "required": ["path", "markdown"],
            "additionalProperties": False,
        },
    ),
    ToolDef(
        name="render_markdown",
        skill="documents",
        risk="low",
        mutating=True,
        description="把 Markdown 文本保存为本会话工作区的 .md 文件，生成后可在会话产物中下载。",
        parameters={
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "工作区内的输出相对路径，缺后缀会自动补 .md"},
                "markdown": {"type": "string", "description": "Markdown 正文"},
            },
            "required": ["path", "markdown"],
            "additionalProperties": False,
        },
    ),
]

_HEADING_RE = re.compile(r"^(#{1,6})\s+(.*)$")
_UL_RE = re.compile(r"^(\s*)[-*+]\s+(.*)$")
_OL_RE = re.compile(r"^(\s*)(\d+)[.)]\s+(.*)$")
_HR_RE = re.compile(r"^\s*([-*_])\1{2,}\s*$")
_TABLE_SEP_RE = re.compile(r"^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$")
_INLINE_RE = re.compile(r"(\*\*[^*\n]+\*\*|__[^_\n]+__|`[^`\n]+`|\*[^*\n]+\*|\[[^\]\n]+\]\([^)\n]+\))")


async def execute(tool: str, args: dict[str, Any]) -> ToolExecutionResult:
    started = time.time()

    def done(success: bool, data: Any = None, error: str | None = None) -> ToolExecutionResult:
        return ToolExecutionResult(
            success=success, data=data, error=error, durationMs=int((time.time() - started) * 1000)
        )

    markdown = args.get("markdown")
    if not isinstance(markdown, str) or not markdown.strip():
        return done(False, error="markdown 不能为空")
    if len(markdown) > MAX_CONTENT_CHARS:
        return done(
            False,
            error=f"正文超过 {MAX_CONTENT_CHARS // 1000}KB，请拆分为多个文件分别导出",
        )

    try:
        if tool == "render_markdown":
            target = workdir.resolve_in(None, _with_suffix(str(args.get("path") or ""), ".md"))
            root = workdir.session_dir()
            workdir.ensure_capacity(root, len(markdown.encode("utf-8")), replacing=target)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(markdown, encoding="utf-8")
            return done(True, _payload(target, root, extra={"format": "markdown"}))

        if tool == "render_docx":
            target = workdir.resolve_in(None, _with_suffix(str(args.get("path") or ""), ".docx"))
            root = workdir.session_dir()
            workdir.ensure_capacity(root, len(markdown.encode("utf-8")), replacing=target)
            target.parent.mkdir(parents=True, exist_ok=True)
            blocks = _render_docx(target, markdown, str(args.get("title") or "").strip())
            return done(True, _payload(target, root, extra={"format": "docx", "blocks": blocks}))
    except workdir.WorkspaceError as err:
        return done(False, error=str(err))
    except _MissingDependency as err:
        return done(False, error=str(err))
    except OSError as err:
        return done(False, error=f"写入文件失败: {err}")
    return done(False, error=f"未知的documents工具: {tool}")


def _with_suffix(path: str, suffix: str) -> str:
    raw = (path or "").strip() or f"document{int(time.time())}{suffix}"
    return raw if raw.lower().endswith(suffix) else f"{raw}{suffix}"


def _payload(target: Path, root: Path, *, extra: dict[str, Any] | None = None) -> dict[str, Any]:
    data: dict[str, Any] = {
        "output_path": str(target),
        "path": workdir.display_path(target, root),
        "workdir": str(root),
        "bytes": target.stat().st_size,
        "name": target.name,
    }
    if extra:
        data.update(extra)
    return data


class _MissingDependency(RuntimeError):
    pass


# -------------------- Markdown → docx --------------------


def _render_docx(target: Path, markdown: str, title: str) -> int:
    try:
        from docx import Document
        from docx.enum.text import WD_ALIGN_PARAGRAPH
        from docx.oxml import OxmlElement
        from docx.oxml.ns import qn
        from docx.shared import Cm, Pt, RGBColor
    except ImportError as err:  # pragma: no cover - 镜像里已装依赖，缺失时明确告知
        raise _MissingDependency(f"服务端未安装 python-docx，无法导出 Word（{err}）") from err

    doc = Document()
    _setup_styles(doc, Pt, qn, OxmlElement)

    if title:
        heading = doc.add_heading(_strip_inline(title), level=0)
        heading.alignment = WD_ALIGN_PARAGRAPH.LEFT

    lines = markdown.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    blocks = 0
    i = 0
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()

        # 围栏代码块
        if stripped.startswith("```"):
            i += 1
            code: list[str] = []
            while i < len(lines) and not lines[i].strip().startswith("```"):
                code.append(lines[i])
                i += 1
            i += 1
            _add_code_block(doc, code, Pt, OxmlElement, qn)
            blocks += 1
            continue

        if not stripped:
            i += 1
            continue

        # 表格：当前行含 |，下一行是分隔行
        if "|" in stripped and i + 1 < len(lines) and _TABLE_SEP_RE.match(lines[i + 1]):
            header = _split_row(stripped)
            rows: list[list[str]] = []
            i += 2
            while i < len(lines) and "|" in lines[i] and lines[i].strip():
                rows.append(_split_row(lines[i].strip()))
                i += 1
            _add_table(doc, header, rows, Pt, OxmlElement, qn, RGBColor)
            blocks += 1
            continue

        heading = _HEADING_RE.match(stripped)
        if heading:
            level = min(len(heading.group(1)), 6)
            doc.add_heading(_strip_inline(heading.group(2).strip()), level=level)
            blocks += 1
            i += 1
            continue

        if _HR_RE.match(stripped):
            _add_rule(doc, OxmlElement, qn)
            blocks += 1
            i += 1
            continue

        ordered = _OL_RE.match(line)
        if ordered:
            indent = len(ordered.group(1).expandtabs(4))
            para = doc.add_paragraph(style="List Number")
            para.paragraph_format.left_indent = Cm(0.75 + 0.6 * (indent // 2))
            _add_runs(para, ordered.group(3), Pt, RGBColor)
            blocks += 1
            i += 1
            continue

        bullet = _UL_RE.match(line)
        if bullet:
            indent = len(bullet.group(1).expandtabs(4))
            para = doc.add_paragraph(style="List Bullet")
            para.paragraph_format.left_indent = Cm(0.75 + 0.6 * (indent // 2))
            _add_runs(para, bullet.group(2), Pt, RGBColor)
            blocks += 1
            i += 1
            continue

        if stripped.startswith(">"):
            para = doc.add_paragraph()
            para.paragraph_format.left_indent = Cm(0.6)
            run_text = stripped.lstrip("> ").strip()
            _add_runs(para, run_text, Pt, RGBColor)
            for run in para.runs:
                run.italic = True
                run.font.color.rgb = RGBColor(0x55, 0x5B, 0x66)
            blocks += 1
            i += 1
            continue

        para = doc.add_paragraph()
        _add_runs(para, stripped, Pt, RGBColor)
        blocks += 1
        i += 1

    target.parent.mkdir(parents=True, exist_ok=True)
    doc.save(str(target))
    return blocks


def _setup_styles(doc: Any, Pt: Any, qn: Any, OxmlElement: Any) -> None:
    """正文中文字体统一成宋体，标题用默认西文加粗 —— 不依赖模板里的东亚字体设置。"""
    normal = doc.styles["Normal"]
    normal.font.size = Pt(10.5)
    rpr = normal.element.get_or_add_rPr()
    fonts = rpr.find(qn("w:rFonts"))
    if fonts is None:
        fonts = OxmlElement("w:rFonts")
        rpr.append(fonts)
    fonts.set(qn("w:eastAsia"), "宋体")
    fonts.set(qn("w:ascii"), "Calibri")
    fonts.set(qn("w:hAnsi"), "Calibri")


def _strip_inline(text: str) -> str:
    return re.sub(r"(\*\*|__|`|\*)", "", text).strip()


def _split_row(line: str) -> list[str]:
    body = line.strip()
    if body.startswith("|"):
        body = body[1:]
    if body.endswith("|"):
        body = body[:-1]
    return [cell.strip() for cell in body.split("|")]


def _add_runs(para: Any, text: str, Pt: Any, RGBColor: Any) -> None:
    for part in _INLINE_RE.split(text):
        if not part:
            continue
        if (part.startswith("**") and part.endswith("**") and len(part) > 4) or (
            part.startswith("__") and part.endswith("__") and len(part) > 4
        ):
            run = para.add_run(part[2:-2])
            run.bold = True
        elif part.startswith("`") and part.endswith("`") and len(part) > 2:
            run = para.add_run(part[1:-1])
            run.font.name = "Consolas"
            run.font.size = Pt(9.5)
        elif part.startswith("*") and part.endswith("*") and len(part) > 2:
            run = para.add_run(part[1:-1])
            run.italic = True
        elif part.startswith("[") and "](" in part and part.endswith(")"):
            label = part[1 : part.index("](")]
            run = para.add_run(label)
            run.font.color.rgb = RGBColor(0x1A, 0x5F, 0xB4)
            run.underline = True
        else:
            para.add_run(part)


def _add_code_block(doc: Any, code: list[str], Pt: Any, OxmlElement: Any, qn: Any) -> None:
    para = doc.add_paragraph()
    para.paragraph_format.left_indent = Pt(6)
    para.paragraph_format.space_before = Pt(4)
    para.paragraph_format.space_after = Pt(6)
    ppr = para._p.get_or_add_pPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), "F4F5F7")
    ppr.append(shd)
    run = para.add_run("\n".join(code) if code else " ")
    run.font.name = "Consolas"
    run.font.size = Pt(9)


def _add_rule(doc: Any, OxmlElement: Any, qn: Any) -> None:
    para = doc.add_paragraph()
    ppr = para._p.get_or_add_pPr()
    borders = OxmlElement("w:pBdr")
    bottom = OxmlElement("w:bottom")
    bottom.set(qn("w:val"), "single")
    bottom.set(qn("w:sz"), "6")
    bottom.set(qn("w:space"), "1")
    bottom.set(qn("w:color"), "D0D5DD")
    borders.append(bottom)
    ppr.append(borders)


def _add_table(
    doc: Any, header: list[str], rows: list[list[str]], Pt: Any, OxmlElement: Any, qn: Any, RGBColor: Any
) -> None:
    cols = max([len(header), *(len(r) for r in rows)]) if (header or rows) else 0
    if cols == 0:
        return
    table = doc.add_table(rows=1, cols=cols)
    table.style = "Table Grid"
    table.autofit = True
    for idx in range(cols):
        cell = table.rows[0].cells[idx]
        text = header[idx] if idx < len(header) else ""
        cell.text = ""
        _add_runs(cell.paragraphs[0], text, Pt, RGBColor)
        for run in cell.paragraphs[0].runs:
            run.bold = True
    for row in rows:
        cells = table.add_row().cells
        for idx in range(cols):
            cells[idx].text = ""
            _add_runs(cells[idx].paragraphs[0], row[idx] if idx < len(row) else "", Pt, RGBColor)
    doc.add_paragraph()
