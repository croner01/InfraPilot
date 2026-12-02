"""真实 shell 命令采集：只记录真的执行过的命令，不合成等价命令。

回归背景：过程区的工具卡只显示「技能 + 入参摘要」，用户看不出到底跑了什么。
但绝大多数 skill（k8s 用 Python client、prom/elk 走 HTTP）根本没有 shell，
硬生生拼一条「等价命令」既不准也容易误导。这里守住两条：
1. 真执行（子进程起来了 / 远端返回 cmdLine）才有记录；
2. 没有执行时快照必须为空 —— 前端据此不渲染命令块。
"""

from __future__ import annotations

import asyncio

from infrapilot import command_trace
from infrapilot.models import ToolExecutionResult
from infrapilot.skills import linux


def test_snapshot_is_empty_when_nothing_ran():
    command_trace.begin()
    assert command_trace.snapshot() == []


def test_local_and_remote_lines_render_differently():
    command_trace.begin()
    command_trace.record("df", ["-h"], host="local")
    command_trace.record_line("cat /etc/hosts", host="node-1")
    assert command_trace.snapshot() == ["df -h", "node-1 $ cat /etc/hosts"]


def test_duplicates_are_folded_and_long_lines_clipped():
    command_trace.begin()
    command_trace.record("ps", ["-ef"])
    command_trace.record("ps", ["-ef"])
    command_trace.record("echo", ["x" * 400])
    out = command_trace.snapshot()
    assert out[0] == "ps -ef"
    assert len(out) == 2
    assert out[1].endswith("…")
    assert len(out[1]) == command_trace.MAX_CHARS + 1


def test_snapshot_reports_hidden_items():
    command_trace.begin()
    for i in range(command_trace.MAX_ITEMS + 3):
        command_trace.record("echo", [str(i)])
    out = command_trace.snapshot()
    assert len(out) == command_trace.MAX_ITEMS + 1
    assert out[-1] == "…（另有 3 条命令未显示）"


def test_concurrent_tasks_keep_separate_buckets():
    async def one(cmd: str) -> list[str]:
        command_trace.begin()
        await asyncio.sleep(0)
        command_trace.record(cmd)
        await asyncio.sleep(0)
        return command_trace.snapshot()

    async def main() -> list[list[str]]:
        return await asyncio.gather(one("df"), one("free"))

    assert asyncio.run(main()) == [["df"], ["free"]]


def test_linux_run_records_only_when_the_process_really_starts():
    command_trace.begin()
    ok = asyncio.run(linux.run("echo", ["hi"]))
    assert ok["stdout"].strip() == "hi"
    assert command_trace.snapshot() == ["echo hi"]

    command_trace.begin()
    missing = asyncio.run(linux.run("infrapilot-no-such-binary", []))
    assert missing["code"] == 127
    assert command_trace.snapshot() == []


def test_credentials_in_command_line_are_redacted():
    command_trace.begin()
    command_trace.record_line("curl -H 'Authorization: Bearer abc123' http://x")
    assert "abc123" not in command_trace.snapshot()[0]


def test_result_payload_carries_commands_only_when_present():
    assert ToolExecutionResult(success=True).commands == []
    assert ToolExecutionResult(success=True, commands=["df -h"]).model_dump()["commands"] == ["df -h"]
