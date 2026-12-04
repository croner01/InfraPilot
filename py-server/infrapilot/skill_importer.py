"""本地技能导入 —— 从上传的 zip 包或手写的 SKILL.md 建立可被诊断召回的技能。

与 `skill_installer`（GitHub 稀疏克隆）互补：那条链路处理的是仓库里的目录，
这条处理的是用户自己机器上的文件。既然来源不可控，第一步不是"装"，而是
**先把包拆开看清楚**：zip slip、软链、压缩炸弹、越权路径一律在落盘之前挡掉。

技能包判定标准与 GitHub 安装保持一致：一个目录里有 `SKILL.md`，且 frontmatter
的 `name` 与目录名一致。目录名最终以 frontmatter 为准（下载来的包常带
`-main` / `-master` 后缀，让用户为此改名是没必要的摩擦）。
"""

from __future__ import annotations

import io
import re
import shutil
import stat
import tempfile
import zipfile
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

from . import db
from .skill_installer import copy_skill_into_place
from .skill_packages import default_skills_dir, parse_frontmatter, skill_store

# 单个压缩包解压后上限。技能包是文本 + 小脚本，正常也就几十 KB；
# 放到 64MB 是给"带样例数据"的包留余量，同时把压缩炸弹挡在写盘之外。
MAX_ARCHIVE_BYTES = 20 * 1024 * 1024
MAX_EXTRACTED_BYTES = 64 * 1024 * 1024
MAX_SINGLE_FILE_BYTES = 8 * 1024 * 1024
MAX_ENTRIES = 800
MAX_SKILLS_PER_ARCHIVE = 40
# 技能包内部再往下找 SKILL.md 的层数：一层是"包了一层目录"，两层是
# 集合目录（skills/xxx/SKILL.md）。再深就是在翻技能内部的附件了。
_MAX_DEPTH = 3

# 目录名允许中文（技能名是给人看的），但不能带路径分隔符或前导符号
_NAME_RE = re.compile(r"^\w[\w.-]{0,63}$", re.UNICODE)
_JUNK_PARTS = {"__MACOSX", ".DS_Store", "Thumbs.db", ".git"}


class SkillImportError(RuntimeError):
    """导入失败：`status` 决定 HTTP 码，`message` 直接展示给操作者。"""

    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


def clean_skill_name(raw: str) -> str:
    name = (raw or "").strip()
    if not name:
        raise SkillImportError("技能名不能为空")
    if not _NAME_RE.match(name):
        raise SkillImportError(
            f"技能名 {name!r} 不合法：只能用字母、数字、点、下划线、连字符，且不能以符号开头（最长 64 字符）"
        )
    if name.startswith("sre-"):
        raise SkillImportError(f"技能名 {name!r} 占用了内置技能前缀 sre-，换一个名字")
    if name in (".", ".."):
        raise SkillImportError("技能名不合法")
    return name


# -------------------- 解包 --------------------


def _member_parts(raw: str) -> list[str]:
    """把 zip 条目名拆成安全的分段；非法直接抛错，不做"纠正后继续"。"""
    name = (raw or "").replace("\\", "/")
    if name.startswith("/") or re.match(r"^[A-Za-z]:", name):
        raise SkillImportError(f"压缩包里有绝对路径条目 {raw!r}：只接受包内相对路径", 422)
    parts = [p for p in name.split("/") if p not in ("", ".")]
    if ".." in parts:
        raise SkillImportError(f"压缩包里有越级路径条目 {raw!r}：拒绝解压", 422)
    return parts


def extract_archive(data: bytes, dest: Path) -> list[str]:
    """安全解包到 dest，返回写出的相对路径列表。"""
    if not data:
        raise SkillImportError("上传的文件是空的")
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as err:
        raise SkillImportError("不是有效的 zip 包：请打包成 .zip 再上传（不要改扩展名）", 422) from err

    with zf:
        infos = zf.infolist()
        if len(infos) > MAX_ENTRIES:
            raise SkillImportError(f"压缩包内条目过多（{len(infos)} > {MAX_ENTRIES}）：技能包不该有这么多文件", 422)
        written: list[str] = []
        total = 0
        for info in infos:
            if info.is_dir():
                continue
            parts = _member_parts(info.filename)
            if not parts or any(p in _JUNK_PARTS for p in parts):
                continue
            # 软链会让"包内路径"指向包外文件，后续 copy 时把宿主机文件带走
            mode = (info.external_attr >> 16) & 0xFFFF
            if mode and stat.S_ISLNK(mode):
                raise SkillImportError(f"压缩包里有符号链接 {info.filename!r}：为安全起见不接受软链", 422)
            if info.file_size > MAX_SINGLE_FILE_BYTES:
                raise SkillImportError(
                    f"压缩包里的 {info.filename} 有 {info.file_size // 1024 // 1024}MB，"
                    f"超过单文件上限 {MAX_SINGLE_FILE_BYTES // 1024 // 1024}MB"
                )
            target = dest.joinpath(*parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            wrote = 0
            try:
                with zf.open(info) as src, open(target, "wb") as out:
                    while True:
                        chunk = src.read(256 * 1024)
                        if not chunk:
                            break
                        wrote += len(chunk)
                        total += len(chunk)
                        # 声明的 file_size 可以伪造，按实际写出的字节数封顶
                        if total > MAX_EXTRACTED_BYTES:
                            raise SkillImportError(
                                f"解压后超过 {MAX_EXTRACTED_BYTES // 1024 // 1024}MB 上限：这个包不是技能包，或者被压缩炸弹撑开了"
                            )
                        out.write(chunk)
            except SkillImportError:
                raise
            except (OSError, zipfile.BadZipFile, RuntimeError) as err:
                raise SkillImportError(f"解压 {info.filename} 失败：{err}", 422) from err
            if wrote == 0 and target.exists():
                target.unlink()
                continue
            written.append("/".join(parts))

    if not written:
        raise SkillImportError("压缩包里没有可用文件：是不是打成了空目录？")
    return written


def _has_skill_md(directory: Path) -> bool:
    return (directory / "SKILL.md").is_file() or (directory / "skill.md").is_file()


def locate_skill_dirs(root: Path) -> list[Path]:
    """在解包结果里按最浅层找出技能目录。

    命中即止：技能目录内部再有子目录（references/scripts）不会各自成为技能；
    允许外面多包一层目录（GitHub 下载的 zip 常带 `-main` 后缀）。
    """
    hits: list[tuple[int, Path]] = []

    def walk(directory: Path, depth: int) -> None:
        if depth > _MAX_DEPTH:
            return
        if _has_skill_md(directory):
            hits.append((depth, directory))
            return
        try:
            children = sorted(directory.iterdir())
        except OSError:
            return
        for child in children:
            if child.is_dir() and not child.name.startswith(".") and child.name not in _JUNK_PARTS:
                walk(child, depth + 1)

    walk(root, 0)
    if not hits:
        return []
    shallowest = min(depth for depth, _ in hits)
    return [path for depth, path in hits if depth == shallowest]


def _read_skill_md(directory: Path) -> tuple[str, dict[str, str], str]:
    path = directory / "SKILL.md"
    if not path.is_file():
        path = directory / "skill.md"
    try:
        raw = path.read_text(encoding="utf-8-sig")
    except UnicodeDecodeError as err:
        raise SkillImportError(f"{directory.name}/SKILL.md 不是 UTF-8 编码：请转成 UTF-8 再打包", 422) from err
    except OSError as err:
        raise SkillImportError(f"读取 SKILL.md 失败：{err}", 422) from err
    try:
        frontmatter, body = parse_frontmatter(raw if raw.startswith("---\n") else raw.replace("\r\n", "\n"))
    except ValueError as err:
        raise SkillImportError(f"SKILL.md 校验失败：{err}", 422) from err
    return raw, frontmatter, body


# -------------------- 落盘 --------------------


def _snapshot_version() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M")


def install_directory(
    src: Path,
    name: str,
    *,
    source: str,
    version: Optional[str] = None,
    overwrite: bool = False,
) -> str:
    """把已校验的目录装进技能库；overwrite 时先备份，失败回滚。"""
    name = clean_skill_name(name)
    target = default_skills_dir() / name
    backup: Optional[Path] = None
    if target.exists():
        if not overwrite:
            raise SkillImportError(
                f"技能 {name} 已存在：勾选「覆盖同名技能」后重试，或先在「已安装技能」里卸载", 409
            )
        backup = Path(tempfile.mkdtemp(prefix="skill-bak-")) / name
        try:
            shutil.move(str(target), str(backup))
        except OSError as err:
            raise SkillImportError(f"备份旧技能失败，未做任何修改：{err}", 500) from err
    try:
        copy_skill_into_place(str(src), str(target))
    except Exception as err:  # noqa: BLE001 - 任何失败都要把旧版本还回去
        if backup is not None:
            shutil.rmtree(target, ignore_errors=True)
            try:
                shutil.move(str(backup), str(target))
            except OSError:
                pass
        raise SkillImportError(f"技能 {name} 安装失败：{err}", getattr(err, "status", 422)) from err
    finally:
        if backup is not None:
            shutil.rmtree(backup.parent, ignore_errors=True)

    db.upsert_skill_row(
        {"name": name, "dir": str(target), "source": source, "version": version or _snapshot_version(), "enabled": 1}
    )
    return name


def import_archive(data: bytes, filename: str, overwrite: bool = False) -> dict[str, Any]:
    """导入 zip：单个技能包或整集合（多个子技能）。"""
    tmp = Path(tempfile.mkdtemp(prefix="skill-zip-"))
    try:
        extract_archive(data, tmp)
        dirs = locate_skill_dirs(tmp)
        if not dirs:
            raise SkillImportError(
                "压缩包里没找到 SKILL.md：请把 SKILL.md 放在压缩包根目录，或放在一个子目录里"
                "（如 pcap-analysis/SKILL.md），也可以打成一个含多个技能子目录的集合包",
                422,
            )
        if len(dirs) > MAX_SKILLS_PER_ARCHIVE:
            raise SkillImportError(
                f"压缩包里有 {len(dirs)} 个技能，超过一次导入上限 {MAX_SKILLS_PER_ARCHIVE} 个：请分包上传", 422
            )

        source = f"upload:{filename or 'upload.zip'}"
        planned: list[tuple[Path, str]] = []
        for directory in dirs:
            _, frontmatter, _ = _read_skill_md(directory)
            planned.append((directory, clean_skill_name(frontmatter["name"])))
        # 同包内重名会让后一个覆盖前一个，静默丢技能比报错难查得多
        seen: set[str] = set()
        for _, name in planned:
            if name in seen:
                raise SkillImportError(f"压缩包里有重名技能 {name}：同一个包里不能出现两个同名技能", 422)
            seen.add(name)

        installed: list[str] = []
        for directory, name in planned:
            installed.append(install_directory(directory, name, source=source, overwrite=overwrite))
        skill_store.refresh()
        return {
            "ok": True,
            "names": installed,
            "name": installed[0],
            "collection": len(installed) > 1,
            "source": source,
        }
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


# -------------------- 手写新建 --------------------


def normalize_frontmatter_text(name: str, description: str, body: str) -> str:
    """由参数生成 frontmatter，正文里的旧 frontmatter 一律丢掉。

    正文自带 frontmatter 时不删会解析出两个 `name:`，后一个覆盖前一个，
    表现为"界面填的名字和实际名字对不上"。
    """
    clean_desc = " ".join((description or "").split())
    if not clean_desc:
        raise SkillImportError("技能描述不能为空：模型靠这句话判断什么时候调用它")
    if len(clean_desc) > 1000:
        raise SkillImportError("技能描述过长（上限 1000 字）：描述只写「什么时候用它」，细节放进正文")
    text = (body or "").replace("\r\n", "\n").strip()
    if text.startswith("---"):
        end = text.find("\n---", 3)
        if end != -1:
            text = text[end + 4 :].lstrip("\n")
    if not text:
        text = f"# {name}\n\n## 何时使用\n\n（待补充）\n\n## 执行步骤\n\n1. （待补充）\n"
    return f"---\nname: {name}\ndescription: {clean_desc}\n---\n\n{text}\n"


def create_skill(name: str, description: str, content: str, overwrite: bool = False) -> str:
    name = clean_skill_name(name)
    text = normalize_frontmatter_text(name, description, content)
    try:
        parse_frontmatter(text)  # 描述里带换行/怪字符在这里就暴露
    except ValueError as err:
        raise SkillImportError(f"生成的 SKILL.md 不合法：{err}", 422) from err

    tmp = Path(tempfile.mkdtemp(prefix="skill-new-"))
    try:
        stage = tmp / name
        stage.mkdir(parents=True)
        (stage / "SKILL.md").write_text(text, encoding="utf-8")
        install_directory(stage, name, source="local", version=_snapshot_version(), overwrite=overwrite)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    skill_store.refresh()
    return name


def update_skill_content(name: str, content: str) -> str:
    """改写已有技能的 SKILL.md 正文（不动 references/scripts 等附件）。"""
    name = clean_skill_name(name)
    skill_store.init()
    pkg = skill_store.get(name)
    if pkg is None:
        raise SkillImportError(f"技能 {name} 未安装", 404)
    text = (content or "").replace("\r\n", "\n")
    if not text.strip():
        raise SkillImportError("SKILL.md 内容不能为空")
    if not text.startswith("---\n"):
        text = normalize_frontmatter_text(name, pkg.frontmatter.get("description", ""), text)
    try:
        frontmatter, _ = parse_frontmatter(text)
    except ValueError as err:
        raise SkillImportError(f"SKILL.md 校验失败：{err}", 422) from err
    if frontmatter["name"] != name:
        raise SkillImportError(
            f"frontmatter.name（{frontmatter['name']}）必须与技能名 {name} 一致：改名请新建一个技能", 422
        )
    path = Path(pkg.dir) / "SKILL.md"
    path.write_text(text, encoding="utf-8")
    db.upsert_skill_row(
        {
            "name": name,
            "dir": pkg.dir,
            # 保留原来源：内置技能的 source 是 NULL，写成 "local" 会把它错归到「本地安装」
            "source": pkg.source,
            "version": _snapshot_version(),
            "enabled": 1 if pkg.enabled else 0,
        }
    )
    skill_store.refresh()
    return name


# -------------------- 详情 --------------------


def _file_tree(root: Path) -> list[dict[str, Any]]:
    files: list[dict[str, Any]] = []
    for path in sorted(root.rglob("*")):
        if not path.is_file() or path.name.startswith("."):
            continue
        try:
            size = path.stat().st_size
        except OSError:
            size = 0
        files.append({"path": path.relative_to(root).as_posix(), "size": size})
    return files


def skill_detail(name: str) -> dict[str, Any]:
    skill_store.init()
    pkg = skill_store.get(name)
    if pkg is None:
        raise SkillImportError(f"技能 {name} 未安装", 404)
    root = Path(pkg.dir)
    skill_md = ""
    for candidate in ("SKILL.md", "skill.md"):
        path = root / candidate
        if path.is_file():
            try:
                skill_md = path.read_text(encoding="utf-8-sig")
            except (OSError, UnicodeDecodeError):
                skill_md = ""
            break
    return {
        "name": pkg.name,
        "description": pkg.frontmatter.get("description", ""),
        "enabled": pkg.enabled,
        "source": pkg.source,
        "version": pkg.version,
        "dir": pkg.dir,
        "skillMd": skill_md,
        "files": _file_tree(root),
        "references": pkg.references,
        "scripts": pkg.scripts,
        "assets": pkg.assets,
    }
