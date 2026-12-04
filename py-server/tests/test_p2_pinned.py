"""P2：显式指定技能（pinned）与定时任务的技能接线。

这一组的价值在于钉住「指定了就一定生效」这条语义：
- 子 Agent 传 skills → 必须落到 pinnedSkills（写 activeSkills 会被本轮选择覆盖）；
- 定时任务配 skills → 建会话时必须写进 pinnedSkills；
- pinned 非空 → 独占本轮选择，不掺自动召回，但 always-on 安全边界仍保留。
"""

from __future__ import annotations

import asyncio

import pytest
from fastapi.testclient import TestClient

from infrapilot import scheduler, sessions, skill_packages
from infrapilot.skill_packages import SkillPackage


@pytest.fixture()
def client():
    from infrapilot.main import app

    with TestClient(app) as c:
        yield c


class _FakeStore:
    """替掉真实技能目录，避免测试依赖仓库里装了哪些技能。"""

    def __init__(self, names: list[str]) -> None:
        self._packages = [
            SkillPackage(name=n, dir=f"/tmp/{n}", frontmatter={"description": n}, body=f"body-{n}")
            for n in names
        ]

    def init(self) -> None:
        return None

    def list(self) -> list[SkillPackage]:
        return list(self._packages)

    def recall(self, query: str, limit: int) -> list[tuple[SkillPackage, float]]:
        # 自动召回永远会命中第一个，pinned 生效时它不该出现
        return [(self._packages[0], 0.9)] if self._packages else []


def _install_fake_store(monkeypatch, names: list[str]) -> None:
    monkeypatch.setattr(skill_packages, "skill_store", _FakeStore(names))
    monkeypatch.setattr(skill_packages, "always_on_for", lambda mode: [])


def test_pinned_is_exclusive(monkeypatch):
    _install_fake_store(monkeypatch, ["alpha", "beta", "gamma"])
    chosen = skill_packages.select_skills_for_turn("随便说点什么", [], pinned=["beta"], task_mode="general")
    assert [p.name for p in chosen] == ["beta"]


def test_pinned_keeps_always_on_safety_skill(monkeypatch):
    _install_fake_store(monkeypatch, ["alpha", "beta", "sre-systematic-debugging"])
    monkeypatch.setattr(skill_packages, "always_on_for", lambda mode: ["sre-systematic-debugging"])
    chosen = skill_packages.select_skills_for_turn("写份周报", [], pinned=["beta"], task_mode="general")
    names = [p.name for p in chosen]
    # 指定技能必须带上，同时诊断方法论这类安全边界不被摘掉
    assert "beta" in names
    assert "sre-systematic-debugging" in names
    assert "alpha" not in names


def test_without_pinned_still_recalls(monkeypatch):
    _install_fake_store(monkeypatch, ["alpha", "beta"])
    chosen = skill_packages.select_skills_for_turn("alpha 相关的问题", [], pinned=None, task_mode="general")
    assert "alpha" in [p.name for p in chosen]


def test_scheduler_trigger_records_pinned_skills(monkeypatch):
    from infrapilot import db

    scheduler_id = "sch-pinned-test"
    db.insert_schedule(
        {
            "id": scheduler_id,
            "name": "定时巡检",
            "cron": "@every 1h",
            "prompt": "检查集群健康",
            "enabled": True,
            "skills": ["sre-systematic-debugging"],
            "created_at": "2026-01-01T00:00:00",
            "updated_at": "2026-01-01T00:00:00",
        }
    )

    async def _noop(session_id: str, text: str) -> None:
        return None

    monkeypatch.setattr(scheduler, "_run_diagnosis", _noop)
    result = asyncio.run(scheduler.scheduler.trigger(scheduler_id))
    assert result["ok"] is True
    created = sessions.get_session(result["sessionId"])
    assert created is not None
    assert created.pinnedSkills == ["sre-systematic-debugging"]


def test_subagent_writes_pinned_not_active(monkeypatch):
    from infrapilot import subagent

    async def _fake_turn(session_id: str, message: str) -> None:
        return None

    monkeypatch.setattr("infrapilot.orchestrator.start_agent_turn", _fake_turn)
    result = asyncio.run(subagent.run_subagent("查一下 nginx 错误", skills=["alpha"]))
    session = sessions.get_session(result["sessionId"])
    assert session is not None
    assert session.pinnedSkills == ["alpha"]
    # activeSkills 是「上一轮选中的结果」，不能在这里被预置，否则会被当成历史
    assert session.activeSkills == []


def test_schedule_route_rejects_uninstalled_skill(client):
    res = client.post(
        "/api/schedules",
        json={"name": "x", "cron": "@every 1h", "prompt": "p", "skills": ["绝对不存在的技能"]},
    )
    assert res.status_code == 400
    assert "绝对不存在的技能" in res.json()["error"]


def test_schedule_route_accepts_empty_skills(client):
    res = client.post("/api/schedules", json={"name": "无技能", "cron": "@every 2h", "prompt": "p"})
    assert res.status_code == 200
    assert res.json()["schedule"]["skills"] == []
