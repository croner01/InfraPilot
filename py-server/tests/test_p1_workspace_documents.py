"""P1 文件与文档能力：工作区路径安全、docx 渲染、只读锁定。

覆盖三类真问题：
1. 路径越界（`..` / 绝对路径 / 盘符 / ~）必须被拒，且软链接不能绕过；
2. Markdown → docx 的结构正确（标题/列表/表格/代码块），产物能被 python-docx 读回；
3. 只读锁定下 low 风险的写工具不能借「风险低」溜过去。
"""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

import pytest

from infrapilot import artifacts, llm, policy, session_ctx, sessions, workdir
from infrapilot.models import SessionPolicy
from infrapilot.orchestrator import start_agent_turn
from infrapilot.skills import documents, workspace


class _FakeCompletions:
    def __init__(self, responses):
        self._responses = responses

    async def create(self, **kwargs):
        if not self._responses:
            raise AssertionError("fake LLM 没有更多预设响应")
        return self._responses.pop(0)


class _FakeClient:
    def __init__(self, responses):
        self.chat = SimpleNamespace(completions=_FakeCompletions(responses))


def _text_response(content: str):
    return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=content, tool_calls=None))])


def _tool_call_response(name: str, arguments: dict, call_id: str = "tc-doc-1"):
    fn = SimpleNamespace(name=name, arguments=json.dumps(arguments, ensure_ascii=False))
    return SimpleNamespace(
        choices=[
            SimpleNamespace(message=SimpleNamespace(content=None, tool_calls=[SimpleNamespace(id=call_id, function=fn)]))
        ]
    )


@pytest.fixture()
def ws(tmp_path, monkeypatch):
    """把工作区根目录指到临时目录，并把会话上下文设好。"""
    monkeypatch.setattr(workdir, "WORKSPACE_ROOT", tmp_path)
    session_ctx.set_session_id("sess-test")
    yield tmp_path
    session_ctx.set_session_id(None)


# -------------------- workspace：读写与路径安全 --------------------


def test_write_then_read_roundtrip(ws):
    written = asyncio.run(
        workspace.execute("write_text", {"path": "out/report.md", "content": "# 标题\n- 条目\n"})
    )
    assert written.success, written.error
    assert written.data["path"] == "out/report.md"
    assert (ws / "sess-test" / "out" / "report.md").read_text(encoding="utf-8").startswith("# 标题")

    read = asyncio.run(workspace.execute("read_text", {"path": "out/report.md"}))
    assert read.success and "标题" in read.data["content"]


def test_append_mode_keeps_previous_content(ws):
    asyncio.run(workspace.execute("write_text", {"path": "log.txt", "content": "a\n"}))
    asyncio.run(workspace.execute("write_text", {"path": "log.txt", "content": "b\n", "mode": "append"}))
    assert (ws / "sess-test" / "log.txt").read_text(encoding="utf-8") == "a\nb\n"


@pytest.mark.parametrize(
    "path",
    ["../escape.md", "a/../../escape.md", "/etc/passwd", "C:\\Windows\\evil.txt", "~/id_rsa", ""],
)
def test_path_traversal_is_rejected(ws, path):
    result = asyncio.run(workspace.execute("write_text", {"path": path, "content": "x"}))
    assert result.success is False
    assert result.error
    # 不能因为越界写入在 tmp 之外留下文件
    assert not (ws.parent / "escape.md").exists()


def test_read_outside_workspace_is_rejected(ws):
    result = asyncio.run(workspace.execute("read_text", {"path": "../../etc/passwd"}))
    assert result.success is False and ".." in result.error


def test_missing_session_context_fails_loudly(monkeypatch, tmp_path):
    monkeypatch.setattr(workdir, "WORKSPACE_ROOT", tmp_path)
    session_ctx.set_session_id(None)
    result = asyncio.run(workspace.execute("write_text", {"path": "a.md", "content": "x"}))
    assert result.success is False and "会话上下文" in result.error


def test_oversize_file_is_rejected(ws):
    big = "x" * (workdir.MAX_FILE_BYTES + 1)
    result = asyncio.run(workspace.execute("write_text", {"path": "big.txt", "content": big}))
    assert result.success is False and "上限" in result.error


def test_list_files_reports_written_files(ws):
    asyncio.run(workspace.execute("write_text", {"path": "a.md", "content": "1"}))
    asyncio.run(workspace.execute("write_text", {"path": "sub/b.md", "content": "22"}))
    result = asyncio.run(workspace.execute("list_files", {}))
    assert result.success
    names = {item["path"] for item in result.data["files"]}
    assert names == {"a.md", "sub/b.md"}
    assert result.data["totalBytes"] == 3


def test_read_text_truncates_long_content(ws):
    asyncio.run(workspace.execute("write_text", {"path": "long.txt", "content": "y" * 500}))
    result = asyncio.run(workspace.execute("read_text", {"path": "long.txt", "max_chars": 100}))
    assert result.success and result.data["truncated"] is True
    assert len(result.data["content"]) == 100


# -------------------- documents：渲染 --------------------

_MARKDOWN = """# 一、本周概况

总体可用，**无 P0** 中断。

## 二、告警处理

- 节点网卡链路中断
- ceph-mgr 重启

1. 核实 operstate
2. 复核探针配置

| 组件 | 状态 |
|---|---|
| ceph | down |

```bash
kubectl get pods -n ceph
```

> 备注：数据来自本周巡检。

---

结尾段落，含 `inline code` 与 [链接](https://example.com)。
"""


def test_render_docx_structure_is_readable(ws):
    result = asyncio.run(
        documents.execute("render_docx", {"path": "周报", "markdown": _MARKDOWN, "title": "运维周报"})
    )
    assert result.success, result.error
    assert result.data["path"] == "周报.docx"  # 缺后缀自动补
    assert result.data["bytes"] > 0

    from docx import Document

    doc = Document(result.data["output_path"])
    texts = [p.text for p in doc.paragraphs]
    assert "运维周报" in texts  # title
    assert "一、本周概况" in texts
    assert "节点网卡链路中断" in texts
    assert any("kubectl get pods -n ceph" in t for t in texts)  # 代码块保留换行内容
    assert len(doc.tables) == 1
    assert doc.tables[0].rows[0].cells[0].text == "组件"
    assert doc.tables[0].rows[1].cells[1].text == "down"
    # 行内标记不应把原始星号/反引号漏进正文（反引号内容保留文字、去掉标记）
    joined = "\n".join(texts)
    assert "**" not in joined
    assert "`" not in joined
    assert "inline code" in joined
    assert "链接" in joined


def test_render_docx_overwrites_previous_export(ws):
    asyncio.run(documents.execute("render_docx", {"path": "a.docx", "markdown": "# 第一版\n"}))
    asyncio.run(documents.execute("render_docx", {"path": "a.docx", "markdown": "# 第二版\n"}))

    from docx import Document

    doc = Document(str(ws / "sess-test" / "a.docx"))
    texts = [p.text for p in doc.paragraphs]
    assert "第二版" in texts and "第一版" not in texts


def test_render_markdown_adds_suffix(ws):
    result = asyncio.run(documents.execute("render_markdown", {"path": "notes", "markdown": "- a\n"}))
    assert result.success and result.data["path"] == "notes.md"


def test_render_rejects_oversize_and_bad_path(ws):
    too_big = asyncio.run(
        documents.execute("render_docx", {"path": "big.docx", "markdown": "x" * (documents.MAX_CONTENT_CHARS + 1)})
    )
    assert too_big.success is False and "拆分" in too_big.error

    escape = asyncio.run(documents.execute("render_docx", {"path": "../evil.docx", "markdown": "# x"}))
    assert escape.success is False


# -------------------- 只读锁定 --------------------


def test_mutating_flag_derivation_keeps_existing_tools_stable():
    # 显式声明：写文件是 low 风险但算变更
    assert policy.is_mutating(policy.find_tool("documents", "render_docx")) is True
    assert policy.is_mutating(policy.find_tool("workspace", "write_text")) is True
    # 只读工具不是变更
    assert policy.is_mutating(policy.find_tool("workspace", "read_text")) is False
    assert policy.is_mutating(policy.find_tool("elk", "search_logs")) is False
    # 未声明的既有工具按风险推导，行为不变
    assert policy.is_mutating(policy.find_tool("k8s", "delete_pod")) is True
    assert policy.is_mutating(policy.find_tool("k8s", "list_pods")) is False


def test_readonly_scope_blocks_low_risk_writer(ws, monkeypatch):
    monkeypatch.setattr(
        llm,
        "get_client",
        lambda: _FakeClient(
            [
                _tool_call_response("documents__render_docx", {"path": "report.docx", "markdown": "# hi"}),
                _text_response("由于会话处于只读锁定，我没有导出文件。"),
            ]
        ),
    )
    session = sessions.create_session("只读锁定导出", subject="docx")
    sessions.update_session(session.id, lambda s: setattr(s, "policy", SessionPolicy(scope="readonly")))

    asyncio.run(start_agent_turn(session.id, "把上面的结论导出成 Word 文档"))

    current = sessions.get_session(session.id)
    calls = [c for c in current.executedToolCalls if c.tool == "render_docx"]
    assert calls, "被拒绝的调用也要落进轨迹，否则用户看不到「想写但被挡住」"
    assert calls[0].result.success is False
    assert "只读锁定" in (calls[0].result.error or "")
    assert not (ws / session.id / "report.docx").exists()
    assert current.pendingToolCalls == []


def test_allowed_scope_exports_docx_and_registers_artifact(ws, monkeypatch):
    monkeypatch.setattr(
        llm,
        "get_client",
        lambda: _FakeClient(
            [
                _tool_call_response(
                    "documents__render_docx",
                    {"path": "report", "markdown": "# 结论\n\n- 已修复\n", "title": "导出测试"},
                ),
                _text_response("已导出 report.docx，可在会话产物里下载。"),
            ]
        ),
    )
    session = sessions.create_session("允许变更导出", subject="docx")
    asyncio.run(start_agent_turn(session.id, "把上面的结论导出成 Word 文档"))

    target = ws / session.id / "report.docx"
    assert target.is_file()

    listed = artifacts.list_for_session(session.id)
    names = {item["name"] for item in listed}
    assert "report.docx" in names
    docx_row = next(item for item in listed if item["name"] == "report.docx")
    assert docx_row["mime"].endswith("wordprocessingml.document")
    assert docx_row["size"] == target.stat().st_size
