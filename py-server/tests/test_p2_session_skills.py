"""P2 收尾：会话级显式指定技能。

此前 pinnedSkills 只有子 Agent 与定时任务两条写入路径，交互式对话里
用户无法指定技能——等于 P2 的「显式指定」在主要使用场景里缺席。
这组用例钉住三件事：
- 建会话带 skills 会落进 pinnedSkills（且能读回，不是只回显）；
- /policy 能设置、替换、清空 skills；
- 不存在 / 超上限 / 类型不对的输入在入口就被拒，不留下「看起来指定了」的假象。
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from infrapilot import skill_packages


@pytest.fixture()
def client():
    from infrapilot.main import app

    with TestClient(app) as c:
        yield c


def _enabled_skills(count: int = 2) -> list[str]:
    skill_packages.skill_store.init()
    names = [p.name for p in skill_packages.skill_store.list() if p.enabled]
    if len(names) < count:
        pytest.skip(f"已启用技能不足 {count} 个")
    return names[:count]


def _new_session(client: TestClient) -> str:
    res = client.post("/api/sessions", json={"title": "技能指定用例"})
    assert res.status_code == 200
    return res.json()["id"]


def test_create_session_with_skills_pins_them(client: TestClient) -> None:
    names = _enabled_skills(1)
    res = client.post("/api/sessions", json={"title": "带技能", "skills": names})
    assert res.status_code == 200
    body = res.json()
    assert body["pinnedSkills"] == names

    # 读回一次：确认写进了会话对象，而不是只在响应里回显
    again = client.get(f"/api/sessions/{body['id']}").json()
    assert again["pinnedSkills"] == names


def test_create_session_rejects_unknown_skill(client: TestClient) -> None:
    res = client.post("/api/sessions", json={"title": "带错技能", "skills": ["no-such-skill-xyz"]})
    assert res.status_code == 400
    assert "未安装" in res.json()["error"]


def test_policy_endpoint_duplicates_are_collapsed(client: TestClient) -> None:
    names = _enabled_skills(1)
    sid = _new_session(client)
    res = client.post(f"/api/sessions/{sid}/policy", json={"skills": [names[0], names[0]]})
    assert res.status_code == 200
    assert res.json()["pinnedSkills"] == [names[0]]


def test_policy_endpoint_sets_replaces_and_clears(client: TestClient) -> None:
    names = _enabled_skills(2)
    sid = _new_session(client)

    first = client.post(f"/api/sessions/{sid}/policy", json={"skills": [names[0]]})
    assert first.status_code == 200
    assert first.json()["pinnedSkills"] == [names[0]]
    assert first.json()["session"]["pinnedSkills"] == [names[0]]

    second = client.post(f"/api/sessions/{sid}/policy", json={"skills": names})
    assert second.json()["pinnedSkills"] == names

    cleared = client.post(f"/api/sessions/{sid}/policy", json={"skills": []})
    assert cleared.status_code == 200
    assert cleared.json()["pinnedSkills"] == []
    assert client.get(f"/api/sessions/{sid}").json()["pinnedSkills"] == []


def test_policy_update_keeps_pinned_skills_when_only_other_fields_change(
    client: TestClient,
) -> None:
    """只改审批策略时不能把手动指定的技能冲掉——请求里没带 skills 表示「不动」。"""
    names = _enabled_skills(1)
    sid = _new_session(client)
    client.post(f"/api/sessions/{sid}/policy", json={"skills": names})

    res = client.post(f"/api/sessions/{sid}/policy", json={"approvalMode": "auto"})
    assert res.status_code == 200
    assert res.json()["policy"]["approvalMode"] == "auto"
    assert res.json()["pinnedSkills"] == names


def test_policy_endpoint_rejects_too_many_skills(client: TestClient) -> None:
    sid = _new_session(client)
    too_many = [f"skill-{i}" for i in range(5)]
    res = client.post(f"/api/sessions/{sid}/policy", json={"skills": too_many})
    assert res.status_code == 400
    assert str(skill_packages.MAX_SKILLS_PER_TURN) in res.json()["error"]


def test_policy_endpoint_rejects_non_list_skills(client: TestClient) -> None:
    sid = _new_session(client)
    res = client.post(f"/api/sessions/{sid}/policy", json={"skills": "sre-systematic-debugging"})
    assert res.status_code == 400
    assert "数组" in res.json()["error"]


def test_skills_update_event_is_emitted(client: TestClient) -> None:
    names = _enabled_skills(1)
    sid = _new_session(client)
    client.post(f"/api/sessions/{sid}/policy", json={"skills": names})

    events = client.get(f"/api/sessions/{sid}/events").json()
    updates = [e for e in events if e["type"] == "skills_update"]
    assert updates, "缺少 skills_update 事件，前端无法在别的标签页同步"
    assert updates[-1]["payload"]["pinnedSkills"] == names


def test_session_list_carries_pinned_skills(client: TestClient) -> None:
    """列表接口必须带技能字段。

    前端切会话时靠列表里的 pinnedSkills 回填「技能」pill；只留详情接口带的话，
    刷新页面就会把「已指定 docx」显示成「自动」，用户以为没指定、后端却仍在独占。
    """
    names = _enabled_skills(1)
    sid = client.post("/api/sessions", json={"title": "列表带技能", "skills": names}).json()["id"]

    rows = client.get("/api/sessions").json()
    row = next(r for r in rows if r["id"] == sid)
    assert row["pinnedSkills"] == names
    assert row["activeSkills"] == []
    # 内部快照不能顺着列表接口漏出去
    assert "state_json" not in row
