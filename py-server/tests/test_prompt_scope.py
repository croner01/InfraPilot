"""System prompt 的 linux 作用域说明 —— 部署形态不同时必须给出不同的 host 语义。

回归背景：模板曾写死「调用 linux 工具时 host 参数固定填 local」，而同一份
prompt 的第 10 条又要求用 inspect_files(hosts=[...]) 做跨节点差分；Server 部署
在 Pod 内时 local 是 Server 容器自身，模型照抄这条指令就会把容器内存当成宿主机/
业务 Pod 的内存。这里锁死两种部署形态各自的措辞。
"""

from __future__ import annotations

import pytest

from infrapilot import prompts


@pytest.fixture
def in_cluster(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("KUBERNETES_SERVICE_HOST", "10.43.0.1")


@pytest.fixture
def on_host(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("KUBERNETES_SERVICE_HOST", raising=False)


def test_prompt_never_hardcodes_local_as_the_only_host(in_cluster):
    prompt = prompts.build_system_prompt("(tools)")
    assert "host 参数固定填" not in prompt
    assert "{{linuxScopeNote}}" not in prompt and "{{pidNote}}" not in prompt


def test_in_cluster_declares_local_is_server_container(in_cluster):
    prompt = prompts.build_system_prompt("(tools)")
    assert "local 是 **Server 容器自身**" in prompt
    # 必须同时给出正确替代路径，否则模型只会被告知「不许用」而不知道用什么
    assert "k8s.get_pod_memory" in prompt
    assert "不能" in prompt and 'linux.get_memory_info(host="local", pid=xxx)' in prompt


def test_on_host_allows_local_to_mean_host_machine(on_host):
    prompt = prompts.build_system_prompt("(tools)")
    assert "local 就是被诊断的宿主机" in prompt
    assert "Server 容器自身" not in prompt


def test_scope_note_covers_remote_and_multi_host_channels(in_cluster):
    note = prompts.render_linux_scope_note()
    assert "hosts=[...]" in note
    assert "Host Registry" in note
    assert "人工审批" in note


def test_scope_rule_appears_once(in_cluster):
    """同一规则在 prompt 里只出现一次，避免两段说明互相打补丁式覆盖。"""
    prompt = prompts.build_system_prompt("(tools)")
    assert prompt.count("local 是 **Server 容器自身**") == 1
