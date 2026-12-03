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


class SkillInstallError(RuntimeError):
    """安装失败：`status` 决定 HTTP 码，`message` 直接展示给操作者。"""

    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


def list_curated_skills() -> list[dict[str, Any]]:
    try:
        return json.loads(_CURATED_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []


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
    """目录里没有 SKILL.md 时，把实际结构说出来，并给一条能直接用的 path。"""
    try:
        entries = sorted(p.name for p in src.iterdir())
    except OSError:
        entries = []
    dirs = [n for n in entries if not n.startswith(".") and (src / n).is_dir()]
    if not dirs:
        return f"路径 {sub_path} 下没有 SKILL.md，也没有子目录：path 需要指向技能包所在的目录"
    with_skill = [n for n in dirs if (src / n / "SKILL.md").exists()]
    shown = "、".join(dirs[:5]) + ("…" if len(dirs) > 5 else "")
    message = f"路径 {sub_path} 是技能集合目录，本身没有 SKILL.md（{len(dirs)} 个子目录：{shown}）"
    if with_skill:
        message += f"；可直接安装其中一个，例如 path 填 {sub_path}/{with_skill[0]}"
    return message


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


def install_from_github(opts: dict[str, Any]) -> str:
    repo = _clean_repo(str(opts.get("repo") or ""))
    sub_path = _clean_sub_path(str(opts.get("path") or ""))
    ref = str(opts.get("ref") or "").strip() or "main"
    token = str(opts.get("token") or "").strip() or None

    dest_name = Path(sub_path).name
    target = default_skills_dir() / dest_name
    if target.exists():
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
        if not (src / "SKILL.md").exists():
            raise SkillInstallError(_missing_skill_md_message(src, sub_path))

        name = copy_skill_into_place(str(src), str(target))
        db.upsert_skill_row(
            {
                "name": dest_name,
                "dir": str(target),
                "source": f"github:{repo}:{sub_path}",
                "version": ref,
                "enabled": 1,
            }
        )
        skill_store.refresh()
        return name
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
