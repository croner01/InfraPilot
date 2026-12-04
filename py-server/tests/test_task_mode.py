"""P0：任务模式判定、提示词分层、completed 终态、技能继承。

这几条覆盖的是「非诊断任务被当成故障诊断处理」这个根因：
- 判定：要成品（文档/脚本/导出）判 general，排查类判 diagnosis，无信号返回 None；
- 组装：通用模式不注入诊断报告契约，也不挂诊断方法论技能；
- 收尾：通用任务正常产出落 completed，不再混进「未出结论」；
- 技能：追问继承上一轮技能，显式指定的技能不被自动召回覆盖。
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from infrapilot import llm, prompts, sessions, skill_packages, task_mode
from infrapilot.models import SessionPolicy
from infrapilot.orchestrator import start_agent_turn

# -------------------- 判定 --------------------


@pytest.mark.parametrize(
    "message",
    [
        "pod 一直重启",
        "生产环境有服务一直重启,帮我看看什么原因",
        "有 Pod 反复 OOMKilled，帮我确认是内存 limit 太低还是应用内存泄漏",
        "看看日志里有没有 502",
        "openstack 虚机创建失败",
        "ceph rbd 挂载超时，pvc 一直 pending",
        "节点 MemoryPressure，有 Pod 被 Evicted",
        "k8s 调度原理是什么",
    ],
)
def test_diagnosis_messages(message):
    assert task_mode.classify(message) == "diagnosis"


@pytest.mark.parametrize(
    "message",
    [
        "把这个排查过程整理成一份 word 文档",
        "写一份 K8s 资源配额方案",
        "帮我写个脚本批量清理僵尸 pod",
        "导出上个月的资源使用报告",
        "翻译成英文",
        "帮我润色这段文字",
        "写个周报",
        "生成一份容量规划报告",
        "把刚才的结论做成 ppt",
    ],
)
def test_general_messages(message):
    assert task_mode.classify(message) == "general"


def test_deliverable_action_beats_diagnosis_words():
    # 句子里有 pod/日志，但诉求是"整理成文档" —— 素材不是排查对象
    assert task_mode.classify("把 pod 重启的排查过程整理成一份文档") == "general"
    assert task_mode.classify("分析这些日志并写一份报告") == "general"


@pytest.mark.parametrize("message", ["", "   ", "今天天气不错", "你好"])
def test_no_signal_returns_none(message):
    assert task_mode.classify(message) is None


def _session(policy_task_mode: str = "auto", resolved: str | None = None):
    return SimpleNamespace(policy=SessionPolicy(taskMode=policy_task_mode), resolvedTaskMode=resolved)


def test_resolve_defaults_to_diagnosis_for_old_sessions():
    # 升级前的老会话没有 resolvedTaskMode：必须保持诊断行为
    assert task_mode.resolve(_session(), "继续") == "diagnosis"
    assert task_mode.current(_session()) == "diagnosis"


def test_resolve_keeps_sticky_mode_on_followup():
    session = _session(resolved="general")
    assert task_mode.resolve(session, "继续") == "general"
    assert task_mode.current(session) == "general"


def test_resolve_switches_back_on_strong_signal():
    session = _session(resolved="general")
    assert task_mode.resolve(session, "pod 又重启了，帮我看下") == "diagnosis"
    session = _session(resolved="diagnosis")
    assert task_mode.resolve(session, "整理成一份文档") == "general"


def test_manual_policy_overrides_classification():
    assert task_mode.resolve(_session("general"), "pod 一直重启") == "general"
    assert task_mode.resolve(_session("diagnosis"), "写一份文档") == "diagnosis"


def test_env_switch_forces_diagnosis(monkeypatch):
    # 灰度回退：等价于 P0 之前的行为
    monkeypatch.setenv("INFRAPILOT_TASK_MODE", "diagnosis-only")
    assert task_mode.resolve(_session("general"), "写一份文档") == "diagnosis"


@pytest.mark.parametrize(
    "message,expected",
    [("继续", True), ("然后呢", True), ("展开说说", True), ("好的", True), ("pod 为什么一直重启", False), ("", True)],
)
def test_is_followup(message, expected):
    assert task_mode.is_followup(message) is expected


# -------------------- 提示词分层 --------------------


def test_diagnosis_prompt_keeps_report_contract():
    prompt = prompts.build_system_prompt("(tools)")
    assert "【根因分析结论】" in prompt
    assert "【诊断计划】" in prompt


def test_general_prompt_drops_report_contract():
    prompt = prompts.build_system_prompt("(tools)", task_mode="general")
    assert "通用任务" in prompt
    # 允许正文里"点名禁止"这些段落（明确告诉模型不要写），但不能再**要求**输出
    assert "请在最后输出一段以" not in prompt
    assert "先输出一段以" not in prompt
    # 安全边界不能因为换模式就丢
    assert "不可信数据" in prompt
    assert "审批" in prompt


def test_general_prompt_has_no_cluster_scope_noise(monkeypatch):
    monkeypatch.setattr(prompts, "get_cluster_scope_note", lambda: "# K8s 目标集群\n- local")
    diagnosis = prompts.build_system_prompt("(tools)")
    general = prompts.build_system_prompt("(tools)", task_mode="general")
    assert "K8s 目标集群" in diagnosis
    assert "K8s 目标集群" not in general


# -------------------- 技能选择 --------------------


def test_followup_keeps_previous_skills():
    selected = [p.name for p in skill_packages.select_skills_for_turn("继续", ["ceph-rbd-108"])]
    assert "ceph-rbd-108" in selected


def test_non_followup_still_gates_irrelevant_previous():
    # 换了个话题：上一轮的专用技能不该硬留
    selected = [
        p.name
        for p in skill_packages.select_skills_for_turn(
            "帮我看看 ems/ecp-dashboard-api 的健康状态和最近事件", ["ceph-rbd-108"]
        )
    ]
    assert "ceph-rbd-108" not in selected


def test_pinned_skills_are_exclusive():
    pinned = ["ceph-rbd-108"]
    selected = [p.name for p in skill_packages.select_skills_for_turn("随便问问", [], pinned=pinned)]
    assert "ceph-rbd-108" in selected


def test_general_mode_does_not_attach_debugging_protocol():
    selected = [p.name for p in skill_packages.select_skills_for_turn("写一份周报", [], task_mode="general")]
    assert "sre-systematic-debugging" not in selected
    diagnosis = [
        p.name
        for p in skill_packages.select_skills_for_turn("写一份周报", [], task_mode="diagnosis")
    ]
    assert "sre-systematic-debugging" in diagnosis


# -------------------- 终态 --------------------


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
    return SimpleNamespace(
        choices=[SimpleNamespace(message=SimpleNamespace(content=content, tool_calls=None))]
    )


def test_general_task_ends_as_completed(monkeypatch):
    monkeypatch.setattr(llm, "get_client", lambda: _FakeClient([_text_response("## 本周运维周报\n- 完成 A\n- 完成 B")]))
    session = sessions.create_session("写周报")
    asyncio.run(start_agent_turn(session.id, "帮我写一份本周运维周报"))
    final = sessions.get_session(session.id)
    assert final.status == "completed"
    assert final.rootCause is None
    assert final.resolvedTaskMode == "general"


def test_diagnosis_task_without_conclusion_still_closed(monkeypatch):
    # 回归：诊断模式下模型没给结论，仍然落 closed（不要被 completed 抢走）
    monkeypatch.setattr(llm, "get_client", lambda: _FakeClient([_text_response("我先看看情况。")]))
    session = sessions.create_session("排查")
    asyncio.run(start_agent_turn(session.id, "pod 一直重启"))
    final = sessions.get_session(session.id)
    assert final.status == "closed"
    assert final.resolvedTaskMode == "diagnosis"


def test_completed_is_terminal():
    assert "completed" in sessions.TERMINAL_STATUSES
    assert "completed" not in sessions.RUNNING_STATUSES
