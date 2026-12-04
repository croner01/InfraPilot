"""本地技能导入：先验安全性，再验"能不能用"。

这些用例刻意不碰网络：zip 由内存现造，技能目录落在 tmp_path。
重点是两类回归——
1. 恶意包（zip slip / 绝对路径 / 软链 / 解压膨胀）必须在写盘前被挡住；
2. 正常包（扁平 / 多包一层 / 集合）都要能装进去并被召回。
"""

from __future__ import annotations

import io
import stat
import zipfile
from pathlib import Path

import pytest

from infrapilot import db
from infrapilot import skill_importer as si
from infrapilot import skill_packages


def _zip(files: dict[str, str]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for name, content in files.items():
            zf.writestr(name, content)
    return buf.getvalue()


def _skill_md(name: str, desc: str = "用来验证导入的技能", body: str = "# 正文\n") -> str:
    return f"---\nname: {name}\ndescription: {desc}\n---\n\n{body}"


@pytest.fixture(autouse=True)
def skills_dir(tmp_path, monkeypatch):
    root = tmp_path / "skills"
    root.mkdir()
    monkeypatch.setenv("INFRAPILOT_SKILLS_DIR", str(root))
    # 两个模块各自 import 了一份 default_skills_dir，都要打桩：
    # 漏掉 skill_packages 那份，refresh() 会去扫仓库里的真实技能目录
    monkeypatch.setattr(si, "default_skills_dir", lambda: root)
    monkeypatch.setattr(skill_packages, "default_skills_dir", lambda: root)
    store = skill_packages.skill_store
    store._initialized = False
    before = {row["name"] for row in db.list_skill_rows()}
    yield root
    # skill_store 是进程级单例：不清干净，后面依赖召回的测试会拿着指向
    # tmp_path（已删除）的技能对象做选择，表现为"常挂技能凭空消失"
    store._initialized = False
    store._by_name.clear()
    store._index.clear()
    for row in db.list_skill_rows():
        if row["name"] not in before:
            db.delete_skill_row(row["name"])


# -------------------- 正常包 --------------------


def test_flat_archive_installs_single_skill(skills_dir):
    """SKILL.md 直接在包根：目录名取 frontmatter.name，而不是上传的文件名。"""
    data = _zip({"SKILL.md": _skill_md("pcap-analysis"), "scripts/analyze.py": "print(1)\n"})

    result = si.import_archive(data, "pcap-analysis.zip")

    assert result["names"] == ["pcap-analysis"]
    assert result["collection"] is False
    target = skills_dir / "pcap-analysis"
    assert (target / "SKILL.md").is_file()
    assert (target / "scripts" / "analyze.py").read_text(encoding="utf-8") == "print(1)\n"
    assert si.skill_detail("pcap-analysis")["source"] == "upload:pcap-analysis.zip"


def test_wrapped_archive_strips_outer_directory(skills_dir):
    """GitHub 下载的包常多套一层 pcap-analysis/，这层不该进技能目录名。"""
    data = _zip(
        {
            "pcap-analysis/SKILL.md": _skill_md("pcap-analysis"),
            "pcap-analysis/references/guide.md": "对照表\n",
        }
    )

    result = si.import_archive(data, "x.zip")

    assert result["names"] == ["pcap-analysis"]
    installed = skills_dir / "pcap-analysis"
    assert (installed / "references" / "guide.md").is_file()
    assert not (installed / "pcap-analysis").exists()


def test_collection_archive_installs_every_skill(skills_dir):
    data = _zip(
        {
            "skills/docx/SKILL.md": _skill_md("docx"),
            "skills/xlsx/SKILL.md": _skill_md("xlsx"),
        }
    )

    result = si.import_archive(data, "collection.zip")

    assert result["collection"] is True
    assert sorted(result["names"]) == ["docx", "xlsx"]
    assert (skills_dir / "docx" / "SKILL.md").is_file()
    assert (skills_dir / "xlsx" / "SKILL.md").is_file()


def test_ignores_macos_junk(skills_dir):
    data = _zip(
        {
            "__MACOSX/._SKILL.md": "junk",
            ".DS_Store": "junk",
            "SKILL.md": _skill_md("clean-one"),
        }
    )

    assert si.import_archive(data, "mac.zip")["names"] == ["clean-one"]
    assert not (skills_dir / "clean-one" / "__MACOSX").exists()


# -------------------- 恶意包 --------------------


@pytest.mark.parametrize("member", ["../evil.txt", "a/../../evil.txt", "..\\evil.txt"])
def test_rejects_parent_traversal(skills_dir, member):
    data = _zip({member: "pwn", "SKILL.md": _skill_md("ok")})

    with pytest.raises(si.SkillImportError) as exc:
        si.import_archive(data, "evil.zip")

    assert exc.value.status == 422
    assert "越级路径" in str(exc.value)
    assert not (skills_dir.parent / "evil.txt").exists()


@pytest.mark.parametrize("member", ["/etc/passwd", "C:/Windows/win.ini"])
def test_rejects_absolute_member(skills_dir, member):
    with pytest.raises(si.SkillImportError) as exc:
        si.import_archive(_zip({member: "x"}), "evil.zip")
    assert "绝对路径" in str(exc.value)


def test_rejects_symlink_member(skills_dir):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("SKILL.md", _skill_md("linked"))
        info = zipfile.ZipInfo("scripts/passwd")
        info.external_attr = (stat.S_IFLNK | 0o777) << 16
        zf.writestr(info, "/etc/passwd")

    with pytest.raises(si.SkillImportError) as exc:
        si.import_archive(buf.getvalue(), "link.zip")
    assert "符号链接" in str(exc.value)


def test_rejects_zip_bomb_by_written_bytes(skills_dir, monkeypatch):
    """按实际写出的字节数封顶：声明的 file_size 是可以伪造的。"""
    monkeypatch.setattr(si, "MAX_EXTRACTED_BYTES", 512)
    data = _zip({"SKILL.md": _skill_md("bomb"), "blob.bin": "x" * 4096})

    with pytest.raises(si.SkillImportError) as exc:
        si.import_archive(data, "bomb.zip")
    assert "上限" in str(exc.value)
    assert not (skills_dir / "bomb").exists()


def test_rejects_non_zip(skills_dir):
    with pytest.raises(si.SkillImportError) as exc:
        si.import_archive(b"not a zip at all", "x.zip")
    assert exc.value.status == 422
    assert "zip" in str(exc.value)


def test_rejects_empty_upload(skills_dir):
    with pytest.raises(si.SkillImportError) as exc:
        si.import_archive(b"", "empty.zip")
    assert "空" in str(exc.value)


def test_archive_without_skill_md_explains_structure(skills_dir):
    with pytest.raises(si.SkillImportError) as exc:
        si.import_archive(_zip({"readme.md": "hi"}), "plain.zip")
    assert "SKILL.md" in str(exc.value)


def test_rejects_duplicate_names_inside_one_archive(skills_dir):
    data = _zip({"a/SKILL.md": _skill_md("same"), "b/SKILL.md": _skill_md("same")})

    with pytest.raises(si.SkillImportError) as exc:
        si.import_archive(data, "dup.zip")
    assert "重名" in str(exc.value)


def test_rejects_missing_description(skills_dir):
    data = _zip({"SKILL.md": "---\nname: nodesc\n---\n\n正文\n"})

    with pytest.raises(si.SkillImportError) as exc:
        si.import_archive(data, "x.zip")
    assert "description" in str(exc.value)


def test_rejects_sre_prefix(skills_dir):
    """sre- 是内置技能前缀，卸载被禁止，装进来就会变成卸不掉的僵尸。"""
    data = _zip({"SKILL.md": _skill_md("sre-fake")})

    with pytest.raises(si.SkillImportError) as exc:
        si.import_archive(data, "x.zip")
    assert "sre-" in str(exc.value)


# -------------------- 覆盖语义 --------------------


def test_existing_skill_needs_explicit_overwrite(skills_dir):
    first = _zip({"SKILL.md": _skill_md("dup", body="# v1\n")})
    si.import_archive(first, "v1.zip")

    with pytest.raises(si.SkillImportError) as exc:
        si.import_archive(first, "v2.zip")
    assert exc.value.status == 409
    assert "覆盖" in str(exc.value)


def test_overwrite_replaces_old_files(skills_dir):
    si.import_archive(_zip({"SKILL.md": _skill_md("dup", body="# v1\n"), "old.txt": "old"}), "v1.zip")

    si.import_archive(
        _zip({"SKILL.md": _skill_md("dup", body="# v2\n"), "new.txt": "new"}), "v2.zip", overwrite=True
    )

    target = skills_dir / "dup"
    assert "# v2" in (target / "SKILL.md").read_text(encoding="utf-8")
    assert (target / "new.txt").is_file()
    # 覆盖是替换而不是合并，旧附件不能残留（否则脚本还是老的）
    assert not (target / "old.txt").exists()


def test_failed_overwrite_restores_previous_version(skills_dir, monkeypatch):
    si.import_archive(_zip({"SKILL.md": _skill_md("keep", body="# good\n")}), "v1.zip")

    def boom(*args, **kwargs):
        raise OSError("disk full")

    # 不用 monkeypatch.undo()：那会把 fixture 对 default_skills_dir 的打桩一起撤掉
    original = si.copy_skill_into_place
    monkeypatch.setattr(si, "copy_skill_into_place", boom)
    with pytest.raises(si.SkillImportError):
        si.import_archive(_zip({"SKILL.md": _skill_md("keep", body="# bad\n")}), "v2.zip", overwrite=True)
    monkeypatch.setattr(si, "copy_skill_into_place", original)

    assert "# good" in (skills_dir / "keep" / "SKILL.md").read_text(encoding="utf-8")


# -------------------- 手写新建 / 编辑 --------------------


def test_create_skill_generates_frontmatter(skills_dir):
    name = si.create_skill("my-skill", "什么时候用它：用户提到 X", "# 正文\n\n步骤一\n")

    text = (skills_dir / name / "SKILL.md").read_text(encoding="utf-8")
    assert text.startswith("---\nname: my-skill\ndescription: 什么时候用它：用户提到 X\n---\n")
    assert "步骤一" in text


def test_create_skill_drops_user_supplied_frontmatter(skills_dir):
    """正文自带 frontmatter 时不能保留：两个 name: 会让界面显示的名字与目录名打架。"""
    si.create_skill("real-name", "描述", "---\nname: other\ndescription: 旧描述\n---\n\n正文\n")

    text = (skills_dir / "real-name" / "SKILL.md").read_text(encoding="utf-8")
    assert text.count("name:") == 1
    assert "other" not in text


def test_create_skill_collapses_multiline_description(skills_dir):
    name = si.create_skill("multi", "第一行\n第二行", "正文")

    text = (skills_dir / name / "SKILL.md").read_text(encoding="utf-8")
    assert "description: 第一行 第二行" in text


@pytest.mark.parametrize("name", ["", "..", "-bad", "a/b", "sre-x", "x" * 65])
def test_create_skill_rejects_bad_names(skills_dir, name):
    with pytest.raises(si.SkillImportError):
        si.create_skill(name, "描述", "正文")


def test_update_content_keeps_attachments(skills_dir):
    si.import_archive(_zip({"SKILL.md": _skill_md("edit-me"), "scripts/a.py": "print(1)\n"}), "a.zip")

    si.update_skill_content("edit-me", "---\nname: edit-me\ndescription: 新描述\n---\n\n新正文\n")

    target = skills_dir / "edit-me"
    assert "新正文" in (target / "SKILL.md").read_text(encoding="utf-8")
    assert (target / "scripts" / "a.py").is_file()


def test_update_content_rejects_renamed_frontmatter(skills_dir):
    si.import_archive(_zip({"SKILL.md": _skill_md("edit-me")}), "a.zip")

    with pytest.raises(si.SkillImportError) as exc:
        si.update_skill_content("edit-me", "---\nname: other\ndescription: d\n---\n\nx\n")
    assert "一致" in str(exc.value)


def test_update_content_fills_missing_frontmatter(skills_dir):
    si.import_archive(_zip({"SKILL.md": _skill_md("bare", desc="原描述")}), "a.zip")

    si.update_skill_content("bare", "只写正文，不带 frontmatter\n")

    text = (skills_dir / "bare" / "SKILL.md").read_text(encoding="utf-8")
    assert "name: bare" in text and "原描述" in text


def test_update_unknown_skill_is_404(skills_dir):
    with pytest.raises(si.SkillImportError) as exc:
        si.update_skill_content("ghost", "x")
    assert exc.value.status == 404


# -------------------- 详情 --------------------


def test_detail_lists_files_and_md(skills_dir):
    si.import_archive(
        _zip(
            {
                "SKILL.md": _skill_md("detail-me", body="# 标题\n"),
                "references/guide.md": "g",
                "templates/report.md": "r",
            }
        ),
        "d.zip",
    )

    detail = si.skill_detail("detail-me")

    paths = {f["path"] for f in detail["files"]}
    assert paths == {"SKILL.md", "references/guide.md", "templates/report.md"}
    assert detail["skillMd"].startswith("---\nname: detail-me")
    assert detail["references"] == ["references/guide.md"]
    assert all(isinstance(f["size"], int) for f in detail["files"])


def test_detail_unknown_skill_is_404(skills_dir):
    with pytest.raises(si.SkillImportError) as exc:
        si.skill_detail("nope")
    assert exc.value.status == 404
