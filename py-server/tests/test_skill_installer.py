"""技能包安装：把「缺 git / 仓库不存在 / 路径不是技能包」翻译成可执行的错误。

全程不碰网络与真 git —— 只验证错误归类与安装后的落盘副作用。
"""

from __future__ import annotations

from pathlib import Path

import pytest

from infrapilot import skill_installer as si


class _Proc:
    def __init__(self, code: int, stderr: str = "") -> None:
        self.returncode = code
        self.stderr = stderr
        self.stdout = ""


@pytest.fixture(autouse=True)
def skills_dir(tmp_path, monkeypatch):
    root = tmp_path / "skills"
    root.mkdir()
    monkeypatch.setenv("INFRAPILOT_SKILLS_DIR", str(root))
    # 同时打桩函数本身：安装目标必须落在 tmp 里，绝不允许写到仓库的 py-server/skills
    monkeypatch.setattr(si, "default_skills_dir", lambda: root)
    return root


def _fake_clone(tree: dict[str, str]):
    """假的克隆：只在「克隆仓库」那一步按 {相对路径: 内容} 铺出仓库结构。

    必须按 action 区分——`sparse-checkout` 调用的最后一个参数是目标子目录，
    照 args[-1] 无脑写会把目录建到仓库工作区里去（曾经真的污染过 py-server/skills）。
    """

    def run(args: list[str], action: str, secret: str | None = None) -> None:
        if action != "克隆仓库":
            return
        root = Path(args[-1])
        assert "pytest" in str(root) or root.name.startswith("skill-install-"), f"克隆目录异常: {root}"
        for rel, content in tree.items():
            path = root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8")

    return run


def test_missing_git_is_an_environment_problem_not_a_bad_request(monkeypatch, skills_dir):
    monkeypatch.setattr(si.shutil, "which", lambda name: None)

    with pytest.raises(si.SkillInstallError) as exc:
        si.install_from_github({"repo": "mattpocock/skills", "path": "skills/engineering/code-review"})

    assert exc.value.status == 503
    assert "git" in str(exc.value)


@pytest.mark.parametrize("repo", ["", "mattpocock", "a/b/c", "https://github.com/a/b", "a/../b"])
def test_rejects_malformed_repo(repo, skills_dir):
    with pytest.raises(si.SkillInstallError) as exc:
        si.install_from_github({"repo": repo, "path": "skills/x"})
    assert exc.value.status == 400
    assert "owner/repo" in str(exc.value) or "不合法" in str(exc.value)


def test_rejects_parent_traversal_in_path(skills_dir):
    with pytest.raises(si.SkillInstallError) as exc:
        si.install_from_github({"repo": "a/b", "path": "skills/../../etc"})
    assert exc.value.status == 400
    assert ".." in str(exc.value)


def test_repository_not_found_becomes_actionable(monkeypatch, skills_dir):
    monkeypatch.setattr(si.shutil, "which", lambda name: "/usr/bin/git")
    monkeypatch.setattr(
        si.subprocess,
        "run",
        lambda *a, **k: _Proc(128, "remote: Repository not found.\nfatal: could not read from remote repository"),
    )

    with pytest.raises(si.SkillInstallError) as exc:
        si.install_from_github({"repo": "mattpocock/skills", "path": "skills/engineering/code-review"})

    assert exc.value.status == 502
    assert "仓库不存在" in str(exc.value)


def test_token_never_leaks_through_git_output(monkeypatch, skills_dir):
    monkeypatch.setattr(si.shutil, "which", lambda name: "/usr/bin/git")
    secret = "ghp_deadbeefdeadbeef"
    stderr = f"fatal: unable to access 'https://x-access-token:{secret}@github.com/a/b.git/': 403"
    monkeypatch.setattr(si.subprocess, "run", lambda *a, **k: _Proc(128, stderr))

    with pytest.raises(si.SkillInstallError) as exc:
        si.install_from_github({"repo": "a/b", "path": "skills/x", "token": secret})

    assert secret not in str(exc.value)
    assert "***" in str(exc.value)


def test_umbrella_directory_points_at_a_real_skill_path(monkeypatch, skills_dir):
    monkeypatch.setattr(
        si,
        "_run_git",
        _fake_clone(
            {
                "skills/engineering/README.md": "集合目录",
                "skills/engineering/code-review/SKILL.md": "---\nname: code-review\ndescription: 代码评审\n---\n",
            }
        ),
    )

    with pytest.raises(si.SkillInstallError) as exc:
        si.install_from_github({"repo": "mattpocock/skills", "path": "skills/engineering"})

    message = str(exc.value)
    assert "没有 SKILL.md" in message
    assert "skills/engineering/code-review" in message


def test_installs_a_valid_skill_package(monkeypatch, skills_dir):
    monkeypatch.setattr(
        si,
        "_run_git",
        _fake_clone({"skills/engineering/code-review/SKILL.md": "---\nname: code-review\ndescription: 代码评审\n---\n"}),
    )
    monkeypatch.setattr(si.db, "upsert_skill_row", lambda row: None)
    monkeypatch.setattr(si.skill_store, "refresh", lambda: None)

    name = si.install_from_github({"repo": "mattpocock/skills", "path": "skills/engineering/code-review"})

    assert name == "code-review"
    assert (skills_dir / "code-review" / "SKILL.md").exists()


def test_existing_skill_is_a_conflict(skills_dir):
    (skills_dir / "code-review").mkdir()

    with pytest.raises(si.SkillInstallError) as exc:
        si.install_from_github({"repo": "a/b", "path": "skills/code-review"})

    assert exc.value.status == 409


def test_invalid_package_is_rolled_back(monkeypatch, skills_dir):
    # frontmatter.name 与目录名不一致 → 校验失败，且不能留下半个技能目录
    monkeypatch.setattr(
        si,
        "_run_git",
        _fake_clone({"skills/code-review/SKILL.md": "---\nname: something-else\ndescription: d\n---\n"}),
    )

    with pytest.raises(si.SkillInstallError) as exc:
        si.install_from_github({"repo": "a/b", "path": "skills/code-review"})

    assert exc.value.status == 422
    assert not (skills_dir / "code-review").exists()
