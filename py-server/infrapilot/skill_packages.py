"""Skill 包（SKILL.md）加载 / 索引 / 按轮选择 —— 对应 `skills/packages/{loader,registry,select}.ts`。"""

from __future__ import annotations

import os
import re
import shutil
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional

from . import db
from .embedder import InMemoryEmbeddingStore, create_embedder
from .task_mode import is_followup

ALWAYS_ON_SKILLS = ["sre-systematic-debugging"]
# 按任务模式区分常挂技能：诊断协议对写文档是纯噪音，通用任务不挂它。
# 结构留成 map 而不是一个列表，是为了以后给 general 模式挂"通用任务方法论"时不用再改调用方。
ALWAYS_ON_SKILLS_BY_MODE: dict[str, list[str]] = {
    "diagnosis": ALWAYS_ON_SKILLS,
    "general": [],
}
MAX_SKILLS_PER_TURN = 4
# 相关性阈值：TF-IDF 对任何中文 query 都会给出非零分，用 0 等于不设门槛，
# 会把无关技能（如某集群专用的存储技能）注入 prompt 并把排查带偏。
MIN_SKILL_SCORE = 0.12


def always_on_for(task_mode: str) -> list[str]:
    return ALWAYS_ON_SKILLS_BY_MODE.get(task_mode, ALWAYS_ON_SKILLS)

_FRONTMATTER_RE = re.compile(r"^([a-zA-Z0-9_-]+):\s*(.*)$")


def default_skills_dir() -> Path:
    if os.environ.get("INFRAPILOT_SKILLS_DIR"):
        return Path(os.environ["INFRAPILOT_SKILLS_DIR"]).resolve()
    return Path(__file__).resolve().parent.parent / "skills"


def bundled_skills_dir() -> Path:
    """镜像里随代码发布的内置技能目录（只读层）。"""
    return Path(__file__).resolve().parent.parent / "skills"


def seed_bundled_skills() -> int:
    """把镜像自带的技能补进可写技能目录，返回补了几个。

    技能目录挪到持久卷（/app/data/skills）之后，从 GitHub 装的技能能活过重新发布；
    但新镜像新增的内置技能不会自己出现在持久卷里，所以启动时按目录名补齐。
    已存在的目录一律不动 —— 用户可能改过内容，或刻意禁用了它。
    """
    target_root = default_skills_dir()
    bundle = bundled_skills_dir()
    if target_root == bundle or not bundle.is_dir():
        return 0
    target_root.mkdir(parents=True, exist_ok=True)
    copied = 0
    for entry in sorted(bundle.iterdir()):
        if not entry.is_dir() or entry.name.startswith(".") or not (entry / "SKILL.md").is_file():
            continue
        dest = target_root / entry.name
        if dest.exists():
            continue
        try:
            shutil.copytree(entry, dest)
            copied += 1
        except OSError:
            continue
    return copied


def parse_frontmatter(text: str) -> tuple[dict[str, str], str]:
    if not text.startswith("---\n"):
        raise ValueError("SKILL.md 缺少 --- frontmatter 起始标记")
    end = text.find("\n---", 4)
    if end == -1:
        raise ValueError("SKILL.md frontmatter 未闭合")
    raw = text[4:end]
    body = re.sub(r"^\n", "", text[end + 4 :])
    frontmatter = {"name": "", "description": "", "requires": ""}
    for line in raw.split("\n"):
        m = _FRONTMATTER_RE.match(line)
        if not m:
            continue
        value = m.group(2).strip().strip("\"'")
        if m.group(1) in frontmatter:
            frontmatter[m.group(1)] = value
    if not frontmatter["name"] or not frontmatter["description"]:
        raise ValueError("SKILL.md frontmatter 必须包含 name 与 description")
    return frontmatter, body


def _list_dir(base: Path) -> list[str]:
    try:
        return [p.name for p in sorted(base.iterdir()) if not p.name.startswith(".")]
    except OSError:
        return []


@dataclass
class SkillPackage:
    name: str
    dir: str
    frontmatter: dict[str, str]
    body: str
    references: list[str] = field(default_factory=list)
    scripts: list[str] = field(default_factory=list)
    assets: list[str] = field(default_factory=list)
    source: Optional[str] = None
    version: Optional[str] = None
    enabled: bool = True


def load_skill_package(directory: Path) -> SkillPackage:
    skill_dir = directory.resolve()
    name = skill_dir.name
    raw = (skill_dir / "SKILL.md").read_text(encoding="utf-8")
    frontmatter, body = parse_frontmatter(raw)
    if frontmatter["name"] != name:
        raise ValueError(f"技能目录名 {name} 与 frontmatter.name {frontmatter['name']} 不一致")
    return SkillPackage(
        name=name,
        dir=str(skill_dir),
        frontmatter=frontmatter,
        body=body,
        references=[f"references/{p}" for p in _list_dir(skill_dir / "references")],
        scripts=[f"scripts/{p}" for p in _list_dir(skill_dir / "scripts")],
        assets=[f"assets/{p}" for p in _list_dir(skill_dir / "assets")],
    )


def scan_skill_packages(base: Optional[Path] = None) -> list[SkillPackage]:
    root = base or default_skills_dir()
    packages: list[SkillPackage] = []
    try:
        entries = sorted(root.iterdir())
    except OSError:
        return packages
    for entry in entries:
        if entry.name.startswith(".") or not entry.is_dir():
            continue
        try:
            packages.append(load_skill_package(entry))
        except (OSError, ValueError):
            continue
    return packages


def skill_to_text(skill: SkillPackage) -> str:
    return "\n".join([f"Skill: {skill.name}", f"Description: {skill.frontmatter['description']}", skill.body])


class SkillStore:
    def __init__(self) -> None:
        self._embedder = create_embedder()
        self._index: InMemoryEmbeddingStore[SkillPackage] = InMemoryEmbeddingStore()
        self._by_name: dict[str, SkillPackage] = {}
        self._initialized = False

    def init(self) -> None:
        if self._initialized:
            return
        self._embedder = create_embedder()
        self._index.clear()
        self._by_name.clear()

        packages = scan_skill_packages()
        rows = {row["name"]: row for row in db.list_skill_rows()}
        self._embedder.fit([skill_to_text(p) for p in packages])
        for p in packages:
            row = rows.get(p.name)
            enabled = (row or {}).get("enabled", 1) == 1
            # 来源与版本只在 DB 里（安装时写入）：不带出来，前端就无从按集合分组
            pkg = SkillPackage(
                **{**p.__dict__, "enabled": enabled, "source": (row or {}).get("source"), "version": (row or {}).get("version")}
            )
            self._by_name[pkg.name] = pkg
            if enabled:
                self._index.add(pkg.name, pkg, self._embedder.embed(skill_to_text(pkg)))
            if row is None:
                db.upsert_skill_row({"name": p.name, "dir": p.dir, "enabled": 1})
        self._initialized = True

    def recall(self, query: str, top_k: int = 3) -> list[tuple[SkillPackage, float]]:
        self.init()
        return [(r.item, r.score) for r in self._index.search(self._embedder.embed(query), top_k, 0.0)]

    def get(self, name: str) -> Optional[SkillPackage]:
        return self._by_name.get(name)

    def list(self) -> list[SkillPackage]:
        return list(self._by_name.values())

    def refresh(self) -> None:
        self._initialized = False
        self.init()

    def set_enabled(self, name: str, enabled: bool) -> None:
        # 只改 enabled 位：upsert 会把 source/version 覆盖成 NULL，
        # 那样「已安装技能」按集合分组就丢了来源，技能市场也认不出它来自哪个仓库。
        if self._by_name.get(name) is None:
            raise ValueError(f"技能 {name} 未安装")
        db.set_skill_enabled_row(name, enabled)
        self.refresh()

    def remove(self, name: str) -> None:
        db.delete_skill_row(name)
        self.refresh()


skill_store = SkillStore()


def to_skill_doc(p: SkillPackage) -> dict[str, str]:
    return {"name": p.name, "description": p.frontmatter["description"], "body": p.body}


def select_skills_for_turn(
    query: str,
    previous: list[str],
    pinned: Optional[list[str]] = None,
    task_mode: str = "diagnosis",
) -> list[SkillPackage]:
    """选本轮要注入的技能正文。

    三档来源，优先级从高到低：
    1. `pinned`：调用方明确指定的技能（子 Agent / 定时任务预置）。给了就**独占**，
       不再叠加自动召回 —— 指定了却混进别的技能，等于没指定。
    2. 追问（"继续"/"然后呢"）：沿用上一轮的技能。这类消息没有新主题，
       重算 TF-IDF 相似度必然掉到阈值以下，会让领域技能在追问时凭空消失。
    3. 正常召回：always-on（按任务模式）+ 上一轮仍相关的 + 本轮命中的。
    """
    skill_store.init()
    by_name = {p.name: p for p in skill_store.list()}
    always_on = [by_name[n] for n in always_on_for(task_mode) if n in by_name and by_name[n].enabled]

    def _merge(candidates: list[Optional[SkillPackage]]) -> list[SkillPackage]:
        merged: list[SkillPackage] = []
        seen: set[str] = set()
        for p in candidates:
            if p is None or not p.enabled or p.name in seen:
                continue
            seen.add(p.name)
            merged.append(p)
            if len(merged) >= MAX_SKILLS_PER_TURN:
                break
        return merged

    if pinned:
        # 显式指定：always-on 仍保留（诊断方法论是安全边界），其余一律不掺
        chosen = _merge([*always_on, *[by_name.get(n) for n in pinned]])
        return chosen

    if previous and is_followup(query):
        return _merge([*always_on, *[by_name.get(n) for n in previous]])

    recalled = skill_store.recall(query, 3)
    positive = [(p, s) for p, s in recalled if s >= MIN_SKILL_SCORE]
    relevant = {p.name for p in always_on} | {p.name for p, _ in positive}

    ordered: list[Optional[SkillPackage]] = [
        *always_on,
        *[by_name.get(n) for n in previous],
        *[by_name.get(p.name) for p, _ in positive],
    ]
    # previous 中的技能只有仍与本轮 query 相关才保留
    return _merge([p for p in ordered if p is not None and (p.name not in previous or p.name in relevant)])
