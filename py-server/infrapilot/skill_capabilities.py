"""能力声明 —— 技能市场用它回答「这个技能装了能真用吗」。

技能只是给模型的说明书，真正能不能干活取决于工具面。用户装过 anthropics 的 docx
技能却发现仍然写不出 Word 文件，就是因为技能描述的能力和当前工具面对不上，而产品
里没有任何地方把这件事说出来。

这里维护一张「能力 → 提供它的工具」的映射：
- 技能在精选目录或 SKILL.md 里声明 `requires: [能力名]`；
- 市场接口比对工具面，回传缺失能力；
- 前端在安装前就能提示「缺代码执行，装了也只能给正文」。

能力名是稳定契约，工具名可以变（比如以后 sandbox 换成别的实现），前端只认能力。
"""

from __future__ import annotations

from typing import Iterable, Optional

# 能力名 -> (展示名, 能提供该能力的工具 id 之一)。空元组表示当前产品完全没有该能力。
_CAPABILITIES: dict[str, tuple[str, tuple[str, ...]]] = {
    "code-exec": ("代码执行", ("sandbox.run",)),
    "file-write": ("文件读写", ("workspace.write_text",)),
    "docx": ("Word 生成", ("documents.render_docx",)),
    "markdown": ("Markdown 导出", ("documents.render_markdown",)),
    "diagram": ("流程图生成", ("drawio.generate_flowchart",)),
    "diag": ("诊断取证", ("k8s.get_pods", "linux.run_command")),
    # 以下能力本产品暂不提供：技能装了也只能给出操作步骤，不能真的执行
    "browser": ("浏览器自动化", ()),
    "image": ("图片生成", ()),
    "audio": ("音视频转写", ()),
    "pdf": ("PDF 处理", ()),
    "xlsx": ("Excel 生成", ()),
}

# 精选目录里写能力名容易拼错，这里给一份别名，减少维护时的低级错误
_ALIASES = {
    "code": "code-exec",
    "execute": "code-exec",
    "sandbox": "code-exec",
    "files": "file-write",
    "file": "file-write",
    "word": "docx",
    "md": "markdown",
    "drawio": "diagram",
    "diagnosis": "diag",
    "web": "browser",
    "playwright": "browser",
    "excel": "xlsx",
    "transcribe": "audio",
}


def normalize(names: Optional[Iterable[str]]) -> list[str]:
    """归一化能力名：去空、走别名、丢弃未知项（未知项不参与判定，避免误报缺能力）。"""
    result: list[str] = []
    for raw in names or []:
        key = str(raw).strip().lower()
        if not key:
            continue
        key = _ALIASES.get(key, key)
        if key in _CAPABILITIES and key not in result:
            result.append(key)
    return result


def label(capability: str) -> str:
    return _CAPABILITIES.get(capability, (capability, ()))[0]


def _tool_ids() -> set[str]:
    """当前工具面（含 P3 的 sandbox 这类按环境开关的模块）。"""
    try:
        from . import policy

        return {f"{t.skill}__{t.name}".replace("__", ".") for t in policy.all_tools()}
    except Exception:  # noqa: BLE001 - 工具面不可读时按「都没有」处理，宁可多提示
        return set()


def _sandbox_enabled() -> bool:
    try:
        from .skills import sandbox

        return bool(sandbox.is_enabled())
    except Exception:  # noqa: BLE001 - 沙箱模块缺失视为未启用
        return False


def available() -> dict[str, bool]:
    """能力 -> 是否可用。code-exec 额外要求沙箱真的开着，否则工具在但调不动。"""
    tools = _tool_ids()
    result: dict[str, bool] = {}
    for name, (_label, providers) in _CAPABILITIES.items():
        if not providers:
            result[name] = False
            continue
        result[name] = any(p.replace("__", ".") in tools for p in providers)
    if "code-exec" in result and result["code-exec"]:
        result["code-exec"] = _sandbox_enabled()
    return result


def missing(capabilities: Optional[Iterable[str]]) -> list[str]:
    """声明里有、但当前提供不了的能力（保持声明顺序，去重）。"""
    wanted = normalize(capabilities)
    state = available()
    return [c for c in wanted if not state.get(c, False)]


def describe_missing(capabilities: Optional[Iterable[str]]) -> str:
    """给前端直接用的一句话，例如「缺代码执行、浏览器自动化」。"""
    miss = missing(capabilities)
    if not miss:
        return ""
    labels = []
    for cap in miss:
        text = label(cap)
        # 中英混排：英文开头的标签前补一个空格，否则「缺PDF 处理」读起来黏在一起
        labels.append((" " if text[:1].isascii() else "") + text)
    return "缺" + "、".join(labels)


def catalog() -> dict[str, dict[str, object]]:
    """完整能力清单（设置页可用它展示「当前支持哪些能力」）。"""
    state = available()
    return {
        name: {"label": spec[0], "available": state.get(name, False), "tools": list(spec[1])}
        for name, spec in _CAPABILITIES.items()
    }


def parse_requires_tools_line(frontmatter: dict[str, str]) -> list[str]:
    """从 SKILL.md frontmatter 读可选的能力声明。

    上游技能的 frontmatter 是扁平 `key: value`，标准里没有依赖字段，所以这里约定
    一行 `requires: code-exec, docx`（本项目扩展，缺省即不声明）。
    """
    raw = str(frontmatter.get("requires") or "").strip()
    if not raw:
        return []
    parts = [p for p in raw.replace("，", ",").split(",")]
    return normalize(parts)
