"""Skill 包安装/卸载 —— 对应已删除的 `server/src/skills/packages/installer.ts`。

从 GitHub 稀疏克隆 SKILL.md 技能包到 `INFRAPILOT_SKILLS_DIR`，或列出精选技能。

安装依赖宿主机的 `git`（稀疏克隆，只取目标目录）。镜像里缺 git 时不再抛裸的
`FileNotFoundError: 'git'`，而是给出可执行的处置建议（见 `_git_binary`）。
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any, Optional

from . import db
from .skill_packages import default_skills_dir, load_skill_package, skill_store

_CURATED_PATH = Path(__file__).resolve().parent / "curated-skills.json"
_GIT_TIMEOUT = 120
# 一次最多装多少个技能：GitHub 上的集合目录（如 anthropics/skills 的 skills/）动辄几十个，
# 全量装进来既撑大提示词也容易踩上下文上限，超限就让人挑着装。
_MAX_COLLECTION = 40


class SkillInstallError(RuntimeError):
    """安装失败：`status` 决定 HTTP 码，`message` 直接展示给操作者。"""

    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


def _load_catalog() -> list[dict[str, Any]]:
    """读取精选目录。兼容两种形态：集合（带 `skills` 数组）与旧的扁平单条。"""
    try:
        raw = json.loads(_CURATED_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    if not isinstance(raw, list):
        return []
    collections: list[dict[str, Any]] = []
    for entry in raw:
        if not isinstance(entry, dict):
            continue
        if isinstance(entry.get("skills"), list):
            skills = [
                {
                    # 透传额外字段（如 requires 能力声明）：这里写死三个 key 会把它们吃掉，
                    # 表现为「目录里明明写了依赖，市场接口却什么都看不出」
                    **{k: v for k, v in s.items() if k not in ("name", "path", "description")},
                    "name": str(s.get("name") or ""),
                    "path": str(s.get("path") or ""),
                    "description": str(s.get("description") or ""),
                }
                for s in entry["skills"]
                if isinstance(s, dict) and s.get("name") and s.get("path")
            ]
            if not skills:
                continue
            collections.append(
                {
                    "repo": str(entry.get("repo") or ""),
                    "label": str(entry.get("label") or entry.get("repo") or ""),
                    "description": str(entry.get("description") or ""),
                    # 集合目录：一键装整个集合时把它交给安装器，由它自己发现子技能
                    "collectionPath": str(entry.get("collectionPath") or Path(skills[0]["path"]).parent.as_posix()),
                    "skills": skills,
                }
            )
        elif entry.get("name") and entry.get("path"):
            # 旧格式：一条一个技能，包成一个单技能集合，前端不必区分两套结构
            collections.append(
                {
                    "repo": str(entry.get("repo") or ""),
                    "label": str(entry.get("repo") or ""),
                    "description": "",
                    "collectionPath": str(Path(str(entry["path"])).parent.as_posix()),
                    "skills": [
                        {
                            "name": str(entry["name"]),
                            "path": str(entry["path"]),
                            "description": str(entry.get("description") or ""),
                        }
                    ],
                }
            )
    return collections


def list_curated_skills() -> list[dict[str, Any]]:
    """扁平列表（`/skills/curated` 的历史返回结构，前端 chip 在用）。"""
    flat: list[dict[str, Any]] = []
    for col in _load_catalog():
        for s in col["skills"]:
            flat.append({**s, "repo": col["repo"]})
    return flat


def list_market() -> list[dict[str, Any]]:
    """技能市场：集合 + 每个技能的真实安装态（不是「有没有收录进 JSON」）。

    徽标曾经拿精选清单当安装态判断，于是从 GitHub 装好的 docx/xlsx/pptx
    仍然显示「可安装」，而清单里存在但从没装过的 openai 技能却显示「已收录」。
    这里改成以本地注册表为准，并带上来处，前端只能照着渲染。
    """
    rows = {row["name"]: row for row in db.list_skill_rows()}
    from . import skill_capabilities

    collections: list[dict[str, Any]] = []
    for col in _load_catalog():
        skills = []
        for s in col["skills"]:
            row = rows.get(s["name"])
            caps = skill_capabilities.normalize(s.get("requires") or [])
            missing = skill_capabilities.missing(caps)
            skills.append(
                {
                    **s,
                    "installed": row is not None,
                    "enabled": bool(row and row["enabled"]),
                    "source": (row or {}).get("source"),
                    # 装了能不能真用：当前工具面提供不了的能力列出来，前端装前就提示
                    "requiresCapabilities": caps,
                    "missingCapabilities": [
                        {"id": c, "label": skill_capabilities.label(c)} for c in missing
                    ],
                    "missingNote": skill_capabilities.describe_missing(caps),
                }
            )
        collections.append(
            {
                **col,
                "skills": skills,
                "total": len(skills),
                "installedCount": sum(1 for s in skills if s["installed"]),
                "limitedCount": sum(1 for s in skills if s["missingCapabilities"]),
            }
        )
    return collections


# git stderr 里能识别的失败原因 → 一句人话（命中即止）
_GIT_FAILURE_HINTS: tuple[tuple[str, str], ...] = (
    ("could not read username", "私有仓库需要 token：勾选 token 字段填 GitHub PAT"),
    ("authentication failed", "认证失败：token 无效或已过期"),
    ("permission denied", "没有该仓库的读取权限（私有仓库请填 token）"),
    ("repository not found", "仓库不存在，或私有仓库没填 token"),
    ("could not resolve host", "服务器解析不了 github.com：检查集群出网与 DNS"),
    ("failed to connect", "服务器连不上 github.com：集群出网可能被拦"),
    ("connection timed out", "连 github.com 超时：集群出网可能被拦"),
    ("couldn't find remote ref", "ref 不存在：分支名写错了？"),
    ("remote branch", "ref 不存在：分支名写错了？"),
    ("no space left", "服务器磁盘写满，清理后再试"),
    ("not a git repository", "克隆目录异常：重试或换台 server 实例"),
)


def _clean_repo(raw: str) -> str:
    repo = raw.strip().strip("/")
    if repo.endswith(".git"):
        repo = repo[: -len(".git")]
    parts = [p for p in repo.split("/") if p]
    if len(parts) != 2 or any(p in {".", ".."} for p in parts):
        raise SkillInstallError(f"repo 要写成 owner/repo，收到 {raw!r}")
    return "/".join(parts)


def _clean_sub_path(raw: str) -> str:
    path = raw.strip().strip("/")
    parts = [p for p in path.split("/") if p not in ("", ".")]
    if not parts:
        raise SkillInstallError("path 必填：仓库内 SKILL.md 所在目录，例如 skills/engineering/code-review")
    if any(p == ".." for p in parts):
        raise SkillInstallError(f"path 不合法：{raw!r}（不能包含 ..）")
    return "/".join(parts)


def _git_binary() -> str:
    git = shutil.which("git")
    if not git:
        # 曾经的报错就是这里：镜像缺 git 直接 FileNotFoundError，界面只显示 Errno 2
        raise SkillInstallError(
            "服务端运行环境里没有 git，无法从 GitHub 克隆技能包：请用带 git 的 server 镜像（v2.1.4+）重启后再试",
            status=503,
        )
    return git


def _git_env() -> dict[str, str]:
    env = os.environ.copy()
    # 容器里没有 tty，缺凭据时让 git 立刻失败，而不是卡在用户名/密码提示上
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GIT_ASKPASS"] = "/bin/true"
    return env


def _redact(text: str, secret: Optional[str]) -> str:
    """git 会在报错里回显带 token 的 URL，不能让 token 进日志和响应。"""
    if not secret:
        return text
    return text.replace(secret, "***")


def _run_git(args: list[str], action: str, secret: Optional[str] = None) -> None:
    git = _git_binary()
    try:
        proc = subprocess.run(
            [git, *args],
            capture_output=True,
            text=True,
            timeout=_GIT_TIMEOUT,
            env=_git_env(),
        )
    except subprocess.TimeoutExpired as err:
        raise SkillInstallError(f"{action}超时（>{_GIT_TIMEOUT}s）：仓库可能过大或网络受限", status=504) from err
    if proc.returncode == 0:
        return
    raise SkillInstallError(_explain_git_failure(action, proc.stderr or proc.stdout, secret), status=502)


def _explain_git_failure(action: str, output: str, secret: Optional[str] = None) -> str:
    text = _redact((output or "").strip(), secret)
    lower = text.lower()
    for needle, hint in _GIT_FAILURE_HINTS:
        if needle in lower:
            return f"{action}失败：{hint}"
    tail = " / ".join(line.strip() for line in text.splitlines() if line.strip())
    return f"{action}失败：{tail[-300:] if tail else 'git 返回非零退出码且没有输出'}"


def _missing_skill_md_message(src: Path, sub_path: str) -> str:
    """目录里没有 SKILL.md、也没有技能子目录时，把实际结构说出来。"""
    try:
        entries = sorted(p.name for p in src.iterdir())
    except OSError:
        entries = []
    dirs = [n for n in entries if not n.startswith(".") and (src / n).is_dir()]
    if not dirs:
        return f"路径 {sub_path} 下没有 SKILL.md，也没有子目录：path 需要指向技能包所在的目录"
    shown = "、".join(dirs[:5]) + ("…" if len(dirs) > 5 else "")
    return f"路径 {sub_path} 下没有 SKILL.md，{len(dirs)} 个子目录里也没有（{shown}）：path 要指向具体的技能包目录"


def _skill_dirs(src: Path) -> list[Path]:
    """集合目录 → 带 SKILL.md 的一级子目录（技能包的判定标准）。"""
    try:
        entries = sorted(src.iterdir(), key=lambda p: p.name)
    except OSError:
        return []
    return [p for p in entries if p.is_dir() and not p.name.startswith(".") and (p / "SKILL.md").is_file()]


def copy_skill_into_place(src: str, target: str) -> str:
    if os.path.exists(target):
        raise SkillInstallError(f"技能 {Path(target).name} 已存在，先卸载或换个目录名", status=409)
    Path(target).parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(src, target)
    try:
        load_skill_package(Path(target))  # 校验失败会抛错
    except Exception as err:  # noqa: BLE001 - 拷贝成功但校验失败，回滚目录避免留半成品
        shutil.rmtree(target, ignore_errors=True)
        raise SkillInstallError(f"技能包校验失败：{err}", status=422) from err
    return Path(target).name


def install_from_github(opts: dict[str, Any]) -> dict[str, Any]:
    """安装单个技能包，或安装整个技能集合。

    path 指向某个技能目录 → 装这一个；path 指向一个「集合目录」（本身没有 SKILL.md，
    子目录里有）→ 把里面所有技能一起装。集合安装是幂等的：已装过的跳过，
    全部已装才报 409；任何一个包校验失败则整体不落盘。
    """
    repo = _clean_repo(str(opts.get("repo") or ""))
    sub_path = _clean_sub_path(str(opts.get("path") or ""))
    ref = str(opts.get("ref") or "").strip() or "main"
    token = str(opts.get("token") or "").strip() or None

    dest_name = Path(sub_path).name
    early_target = default_skills_dir() / dest_name
    if early_target.exists():
        # 单个技能目录重名时快速失败，省一次克隆；集合目录很少重名
        raise SkillInstallError(f"技能 {dest_name} 已安装，先卸载或换个目录名", status=409)

    tmp = tempfile.mkdtemp(prefix="skill-install-")
    try:
        repo_url = (
            f"https://x-access-token:{token}@github.com/{repo}.git" if token else f"https://github.com/{repo}.git"
        )
        _run_git(
            ["clone", "--depth", "1", "--filter=blob:none", "--sparse", "-b", ref, repo_url, tmp],
            "克隆仓库",
            token,
        )
        _run_git(["-C", tmp, "sparse-checkout", "set", sub_path], "检出子目录", token)

        src = Path(tmp) / sub_path
        if not src.is_dir():
            raise SkillInstallError(
                f"仓库分支 {ref} 下没有目录 {sub_path}：检查 path 拼写，或换个 ref（分支 / 标签）"
            )

        if (src / "SKILL.md").is_file():
            targets = [src]
            collection = False
        else:
            targets = _skill_dirs(src)
            collection = True
            if not targets:
                raise SkillInstallError(_missing_skill_md_message(src, sub_path))
            if len(targets) > _MAX_COLLECTION:
                raise SkillInstallError(
                    f"集合 {sub_path} 下有 {len(targets)} 个技能，超过一次安装上限 {_MAX_COLLECTION} 个："
                    f"请分开安装，例如 path 填 {sub_path}/{targets[0].name}",
                    status=422,
                )

        # 先整体校验再落盘：集合里有一个坏包就全不装，避免留下装一半的集合
        for item in targets:
            try:
                load_skill_package(item)
            except Exception as err:  # noqa: BLE001
                raise SkillInstallError(f"技能包 {item.name} 校验失败：{err}", status=422) from err

        names: list[str] = []
        skipped: list[str] = []
        created: list[Path] = []
        try:
            for item in targets:
                target = default_skills_dir() / item.name
                if target.exists():
                    skipped.append(item.name)
                    continue
                child_path = f"{sub_path}/{item.name}" if collection else sub_path
                copy_skill_into_place(str(item), str(target))
                created.append(target)
                db.upsert_skill_row(
                    {
                        "name": item.name,
                        "dir": str(target),
                        "source": f"github:{repo}:{child_path}",
                        "version": ref,
                        "enabled": 1,
                    }
                )
                names.append(item.name)
        except Exception:
            for path in created:
                shutil.rmtree(path, ignore_errors=True)
            for name in names:
                db.delete_skill_row(name)
            raise

        if not names:
            if collection:
                raise SkillInstallError(
                    f"集合 {sub_path} 里的 {len(skipped)} 个技能都已安装，无需重复安装", status=409
                )
            raise SkillInstallError(f"技能 {dest_name} 已安装，先卸载或换个目录名", status=409)

        skill_store.refresh()
        return {
            "name": names[0],
            "names": names,
            "collection": collection,
            "skipped": skipped,
        }
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def uninstall_skill(name: str) -> None:
    if name.startswith("sre-"):
        raise RuntimeError(f"内置技能 {name} 禁止卸载")
    pkg = skill_store.get(name)
    if not pkg:
        raise RuntimeError(f"技能 {name} 未安装")
    shutil.rmtree(pkg.dir, ignore_errors=True)
    skill_store.remove(name)
