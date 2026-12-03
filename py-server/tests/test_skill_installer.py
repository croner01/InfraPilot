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


def test_umbrella_directory_installs_every_sub_skill(monkeypatch, skills_dir):
    """集合目录（本身没有 SKILL.md）→ 装里面所有技能，而不是报错让人挑。"""
    monkeypatch.setattr(
        si,
        "_run_git",
        _fake_clone(
            {
                "skills/engineering/README.md": "集合目录",
                "skills/engineering/code-review/SKILL.md": "---\nname: code-review\ndescription: 代码评审\n---\n",
                "skills/engineering/diagnosing-bugs/SKILL.md": "---\nname: diagnosing-bugs\ndescription: 缺陷定位\n---\n",
            }
        ),
    )
    monkeypatch.setattr(si.db, "upsert_skill_row", lambda row: None)
    monkeypatch.setattr(si.skill_store, "refresh", lambda: None)

    result = si.install_from_github({"repo": "mattpocock/skills", "path": "skills/engineering"})

    assert result["collection"] is True
    assert result["names"] == ["code-review", "diagnosing-bugs"]
    assert result["name"] == "code-review"
    assert result["skipped"] == []
    assert (skills_dir / "code-review" / "SKILL.md").exists()
    assert (skills_dir / "diagnosing-bugs" / "SKILL.md").exists()


def test_directory_without_any_skill_md_still_explains_the_structure(monkeypatch, skills_dir):
    monkeypatch.setattr(si, "_run_git", _fake_clone({"skills/engineering/README.md": "只有说明"}))

    with pytest.raises(si.SkillInstallError) as exc:
        si.install_from_github({"repo": "mattpocock/skills", "path": "skills/engineering"})

    assert exc.value.status == 400
    assert "没有 SKILL.md" in str(exc.value)


def test_collection_skips_skills_that_are_already_installed(monkeypatch, skills_dir):
    (skills_dir / "code-review").mkdir()
    monkeypatch.setattr(
        si,
        "_run_git",
        _fake_clone(
            {
                "skills/engineering/code-review/SKILL.md": "---\nname: code-review\ndescription: 代码评审\n---\n",
                "skills/engineering/diagnosing-bugs/SKILL.md": "---\nname: diagnosing-bugs\ndescription: 缺陷定位\n---\n",
            }
        ),
    )
    monkeypatch.setattr(si.db, "upsert_skill_row", lambda row: None)
    monkeypatch.setattr(si.skill_store, "refresh", lambda: None)

    result = si.install_from_github({"repo": "mattpocock/skills", "path": "skills/engineering"})

    # 幂等：已装的跳过并回报，不能整个集合都装不上
    assert result["names"] == ["diagnosing-bugs"]
    assert result["skipped"] == ["code-review"]


def test_collection_with_everything_installed_is_a_conflict(monkeypatch, skills_dir):
    (skills_dir / "code-review").mkdir()
    (skills_dir / "diagnosing-bugs").mkdir()
    monkeypatch.setattr(
        si,
        "_run_git",
        _fake_clone(
            {
                "skills/engineering/code-review/SKILL.md": "---\nname: code-review\ndescription: 代码评审\n---\n",
                "skills/engineering/diagnosing-bugs/SKILL.md": "---\nname: diagnosing-bugs\ndescription: 缺陷定位\n---\n",
            }
        ),
    )

    with pytest.raises(si.SkillInstallError) as exc:
        si.install_from_github({"repo": "mattpocock/skills", "path": "skills/engineering"})

    assert exc.value.status == 409
    assert "都已安装" in str(exc.value)


def test_collection_with_a_broken_package_installs_nothing(monkeypatch, skills_dir):
    monkeypatch.setattr(
        si,
        "_run_git",
        _fake_clone(
            {
                "skills/engineering/code-review/SKILL.md": "---\nname: code-review\ndescription: 代码评审\n---\n",
                "skills/engineering/broken/SKILL.md": "---\nname: something-else\ndescription: d\n---\n",
            }
        ),
    )
    monkeypatch.setattr(si.db, "upsert_skill_row", lambda row: None)
    monkeypatch.setattr(si.skill_store, "refresh", lambda: None)

    with pytest.raises(si.SkillInstallError) as exc:
        si.install_from_github({"repo": "mattpocock/skills", "path": "skills/engineering"})

    assert exc.value.status == 422
    assert "broken" in str(exc.value)
    # 整体不落盘：不能留下装一半的集合
    assert not (skills_dir / "code-review").exists()
    assert not (skills_dir / "broken").exists()


def test_collection_over_the_cap_is_rejected(monkeypatch, skills_dir):
    monkeypatch.setattr(si, "_MAX_COLLECTION", 1)
    monkeypatch.setattr(
        si,
        "_run_git",
        _fake_clone(
            {
                "skills/many/a/SKILL.md": "---\nname: a\ndescription: d\n---\n",
                "skills/many/b/SKILL.md": "---\nname: b\ndescription: d\n---\n",
            }
        ),
    )

    with pytest.raises(si.SkillInstallError) as exc:
        si.install_from_github({"repo": "a/b", "path": "skills/many"})

    assert exc.value.status == 422
    assert "上限" in str(exc.value)


def test_installs_a_valid_skill_package(monkeypatch, skills_dir):
    monkeypatch.setattr(
        si,
        "_run_git",
        _fake_clone({"skills/engineering/code-review/SKILL.md": "---\nname: code-review\ndescription: 代码评审\n---\n"}),
    )
    monkeypatch.setattr(si.db, "upsert_skill_row", lambda row: None)
    monkeypatch.setattr(si.skill_store, "refresh", lambda: None)

    result = si.install_from_github({"repo": "mattpocock/skills", "path": "skills/engineering/code-review"})

    assert result["name"] == "code-review"
    assert result["collection"] is False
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


def test_market_reports_real_installation_state(monkeypatch):
    """徽标必须看注册表，而不是「有没有被写进精选 JSON」。

    线上就栽在这里：从 GitHub 装好的 docx/xlsx/pptx 全显示「可安装」，
    而清单里有、实际没装的 openai 技能显示「已收录」。
    """
    monkeypatch.setattr(
        si,
        "_load_catalog",
        lambda: [
            {
                "repo": "anthropics/skills",
                "label": "anthropics/skills",
                "description": "",
                "collectionPath": "skills",
                "skills": [
                    {"name": "pdf", "path": "skills/pdf", "description": ""},
                    {"name": "docx", "path": "skills/docx", "description": ""},
                ],
            }
        ],
    )
    monkeypatch.setattr(
        si.db,
        "list_skill_rows",
        lambda: [
            {"name": "docx", "enabled": 1, "source": "github:anthropics/skills:skills/docx", "version": "main"},
        ],
    )

    market = si.list_market()
    collection = market[0]

    assert collection["total"] == 2
    assert collection["installedCount"] == 1
    by_name = {s["name"]: s for s in collection["skills"]}
    assert by_name["docx"]["installed"] is True
    assert by_name["docx"]["enabled"] is True
    assert by_name["docx"]["source"] == "github:anthropics/skills:skills/docx"
    assert by_name["pdf"]["installed"] is False


def test_curated_flat_list_keeps_the_old_shape():
    for item in si.list_curated_skills():
        assert {"name", "path", "description", "repo"} <= set(item)


def test_seed_bundled_skills_only_fills_the_gaps(tmp_path, monkeypatch):
    from infrapilot import skill_packages as sp

    target = tmp_path / "data-skills"
    bundle = tmp_path / "image-skills"
    for name in ("sre-builtin", "ceph-rbd-108"):
        (bundle / name).mkdir(parents=True)
        (bundle / name / "SKILL.md").write_text(f"---\nname: {name}\ndescription: d\n---\n", encoding="utf-8")
    (target / "sre-builtin").mkdir(parents=True)
    (target / "sre-builtin" / "SKILL.md").write_text("---\nname: sre-builtin\ndescription: 改过\n---\n", encoding="utf-8")

    monkeypatch.setattr(sp, "default_skills_dir", lambda: target)
    monkeypatch.setattr(sp, "bundled_skills_dir", lambda: bundle)

    assert sp.seed_bundled_skills() == 1
    assert (target / "ceph-rbd-108" / "SKILL.md").exists()
    # 已存在的不能被镜像版本覆盖（用户可能改过）
    assert "改过" in (target / "sre-builtin" / "SKILL.md").read_text(encoding="utf-8")
    assert sp.seed_bundled_skills() == 0
