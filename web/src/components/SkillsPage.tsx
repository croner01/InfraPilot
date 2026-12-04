import { useCallback, useEffect, useRef, useState } from "react";
import {
  approveFactoryDraft,
  createSkill,
  exportDrawioDiagram,
  generateFactoryDraft,
  generateDrawioFlowchart,
  getSkillDetail,
  installSkill,
  listFactoryPending,
  listFactorySessions,
  listSkillMarket,
  listSkills,
  rejectFactoryDraft,
  setSkillEnabled,
  uninstallSkill,
  updateSkillContent,
  uploadSkillPackage,
  type FactoryDraft,
  type FactorySession,
  type LogRelation,
  type MarketCollection,
  type SkillDetail,
  type SkillImportResult,
  type SkillInstallResult,
  type SkillPackageInfo,
  downloadDrawioUrl,
} from "../lib/api.js";
import {
  BADGE_LABEL,
  groupInstalledSkills,
  marketBadge,
  parseSkillSource,
  splitSkillFrontmatter,
} from "../lib/skill-market.js";
import { formatBytes } from "../lib/files.js";
import { Markdown } from "./ui/Markdown.js";
import { DrawioImageViewer } from "./DrawioImageViewer.js";
import { SandboxStatusCard } from "./settings/SandboxStatusCard.js";

type NotifyFn = (msg: string, type?: "error" | "success") => void;

interface SkillsPageProps {
  notify: NotifyFn;
}

type SkillTab = "market" | "local" | "installed" | "factory" | "drawio";

const TABS: Array<{ key: SkillTab; label: string; desc: string }> = [
  { key: "market", label: "技能市场", desc: "安装开源 SKILL.md 技能包" },
  { key: "local", label: "本地技能", desc: "上传 zip 或手写新建" },
  { key: "installed", label: "已安装技能", desc: "启停与卸载" },
  { key: "factory", label: "Skill Factory", desc: "从诊断会话自主生成技能" },
  { key: "drawio", label: "流程图生成", desc: "依赖关系导出 draw.io" },
];

export function SkillsPage({ notify }: SkillsPageProps) {
  const [tab, setTab] = useState<SkillTab>("market");
  // 详情面板由页面持有：从「已安装技能」和「本地技能」两处都能打开
  const [inspect, setInspect] = useState<string | null>(null);

  const openInspect = (name: string) => {
    setInspect(name);
    // 详情面板在标签页上方，而页面滚动发生在外层容器里（不是 window）：
    // window.scrollTo 在这儿不起作用，必须等面板挂载后 scrollIntoView
    requestAnimationFrame(() => {
      document.querySelector(".skill-detail")?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  };

  return (
    <div className="skills-page">
      <div className="page-header">
        <h1 className="page-header__title">技能中心</h1>
        <p className="page-header__subtitle">安装开源技能、上传或新建本地技能，并支持从诊断会话自主沉淀新技能</p>
      </div>
      <SandboxStatusCard notify={notify} />
      {inspect && <SkillDetailPanel name={inspect} notify={notify} onClose={() => setInspect(null)} />}
      <div className="skills-tabs">
        {TABS.map((t) => (
          <button
            key={t.key}
            className={`skills-tab${tab === t.key ? " skills-tab--active" : ""}`}
            onClick={() => setTab(t.key)}
          >
            <span className="skills-tab__label">{t.label}</span>
            <span className="skills-tab__desc">{t.desc}</span>
          </button>
        ))}
      </div>
      <div className="main__content">
        {tab === "market" && <SkillMarketSection notify={notify} />}
        {tab === "local" && <SkillLocalSection notify={notify} onInspect={openInspect} />}
        {tab === "installed" && <SkillPackagesSection notify={notify} onInspect={openInspect} />}
        {tab === "factory" && <SkillFactorySection notify={notify} />}
        {tab === "drawio" && <DrawioFlowchartSkill notify={notify} />}
      </div>
    </div>
  );
}

/* ================= 本地技能：上传 zip / 手写新建 ================= */

const SKILL_TEMPLATE = `# 技能标题

## 何时使用

- 用户提到 …… 时使用；只问原理时不要用。

## 开始前确认

- 需要哪些输入（文件 / 集群 / 时间范围），缺了先问，不要猜。

## 执行步骤

1. 先取事实数据（命令或脚本），不要凭印象下结论。
2. 按事实定位原因，拿不到的数据标「未获取」。

## 输出要求

- 先结论后依据，数字必须来自实际执行。
`;

function describeSource(source?: string | null): string {
  const parsed = parseSkillSource(source);
  if (parsed.kind === "github") return `GitHub · ${parsed.repo}/${parsed.path}`;
  if (parsed.kind === "upload") return `本地上传 · ${parsed.filename}`;
  return "本地创建";
}

/** 文件角标：用扩展名文字而不是 emoji —— 无彩色字体的环境里 emoji 会变成豆腐块 */
function fileBadge(path: string): string {
  const dot = path.lastIndexOf(".");
  const ext = dot > 0 ? path.slice(dot + 1).toUpperCase() : "";
  const known = ["MD", "PY", "JS", "TS", "SH", "JSON", "YAML", "YML", "TXT", "CSV", "HTML", "PNG", "SVG"];
  if (ext && known.includes(ext)) return ext;
  return "FILE";
}

/** 按顶层目录分组：references/ scripts/ templates/ 各自一节，比一条长列表好找 */
function groupSkillFiles(files: SkillDetail["files"]): Array<{ dir: string; items: SkillDetail["files"] }> {
  const map = new Map<string, SkillDetail["files"]>();
  for (const f of files) {
    const slash = f.path.indexOf("/");
    const dir = slash > 0 ? f.path.slice(0, slash) : "根目录";
    const list = map.get(dir) ?? [];
    list.push(f);
    map.set(dir, list);
  }
  return [...map.entries()].map(([dir, items]) => ({ dir, items }));
}

function SkillLocalSection({ notify, onInspect }: { notify: NotifyFn; onInspect: (name: string) => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [overwrite, setOverwrite] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [lastResult, setLastResult] = useState<SkillImportResult | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [content, setContent] = useState("");
  const [creating, setCreating] = useState(false);

  const pick = (picked: File | null | undefined) => {
    if (!picked) return;
    if (!/\.zip$/i.test(picked.name)) {
      notify("只支持 .zip 技能包：把技能目录打包成 zip 再上传");
      return;
    }
    setFile(picked);
    setLastResult(null);
  };

  const reportConflict = (message: string, status?: number) => {
    // 409 = 同名已存在。直接告诉人「勾这个再点一次」，比让他去已安装列表里翻要快
    notify(status === 409 ? `${message}（勾选「覆盖同名技能」后重试）` : message);
  };

  const doUpload = async () => {
    if (!file) {
      notify("请先选择 zip 技能包");
      return;
    }
    setUploading(true);
    const res = await uploadSkillPackage(file, overwrite, (err) => reportConflict(err.message, err.status));
    setUploading(false);
    if (!res) return;
    setLastResult(res);
    setFile(null);
    if (inputRef.current) inputRef.current.value = "";
    notify(
      res.collection
        ? `已导入 ${res.names.length} 个技能：${res.names.join("、")}，下一轮对话即可召回`
        : `技能 ${res.name} 已导入，下一轮对话即可召回`,
      "success",
    );
  };

  const doCreate = async () => {
    if (!name.trim()) {
      notify("请填写技能名");
      return;
    }
    if (!description.trim()) {
      notify("请填写描述：模型靠这句话判断什么时候调用它");
      return;
    }
    setCreating(true);
    const res = await createSkill(
      { name: name.trim(), description: description.trim(), content, overwrite },
      (err) => reportConflict(err.message, err.status),
    );
    setCreating(false);
    if (!res) return;
    notify(`技能 ${res.name} 已创建，下一轮对话即可召回`, "success");
    setName("");
    setDescription("");
    setContent("");
    onInspect(res.name);
  };

  return (
    <>
      <section className="skill-card">
        <div className="skill-card__header">
          <div className="skill-card__icon">⬆️</div>
          <div>
            <h2 className="skill-card__title">上传技能压缩包</h2>
            <p className="skill-card__desc">
              支持单个技能（<code>SKILL.md</code> 在包根或多套一层目录）与整集合（多个子目录各带 SKILL.md）。
              包内路径逐条校验：越级路径、绝对路径、符号链接、解压后超限一律拒绝。
            </p>
          </div>
        </div>
        <div className="skill-card__body">
          <div
            className={`skill-drop${dragging ? " skill-drop--active" : ""}${file ? " skill-drop--filled" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              pick(e.dataTransfer.files?.[0]);
            }}
            onClick={() => inputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") inputRef.current?.click();
            }}
          >
            <input
              ref={inputRef}
              type="file"
              accept=".zip,application/zip"
              hidden
              onChange={(e) => pick(e.target.files?.[0])}
            />
            <span className="skill-drop__name">{file ? `📄 ${file.name}` : "把 zip 拖到这里，或点击选择"}</span>
            <span className="skill-drop__hint">
              {file
                ? `${formatBytes(file.size)} · 点击可重新选择`
                : "结构示例：SKILL.md + references/ + scripts/ + templates/"}
            </span>
          </div>
          <div className="skill-card__actions">
            <button className="btn btn--primary" onClick={doUpload} disabled={uploading || !file}>
              {uploading ? "导入中…" : "上传并导入"}
            </button>
            <label className="toggle">
              <input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} />
              <span className="toggle__track" />
              <span className="toggle__label">覆盖同名技能</span>
            </label>
          </div>
          {lastResult && (
            <div className="skill-import-result">
              <span className="skill-import-result__title">
                已导入 {lastResult.names.length} 个技能
              </span>
              <div className="skill-import-result__list">
                {lastResult.names.map((n) => (
                  <button key={n} className="chip chip--link" onClick={() => onInspect(n)}>
                    {n} ›
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>

      <section className="skill-card">
        <div className="skill-card__header">
          <div className="skill-card__icon">✍️</div>
          <div>
            <h2 className="skill-card__title">手写新建技能</h2>
            <p className="skill-card__desc">
              只写正文，<code>name</code> 与 <code>description</code> 由服务端生成 frontmatter。建好后可继续在详情面板里改正文。
            </p>
          </div>
        </div>
        <div className="skill-card__body">
          <div className="install-form">
            <div className="install-form__row">
              <input
                className="input"
                placeholder="技能名，如 disk-latency-triage（字母/数字/连字符）"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
            <div className="install-form__row">
              <textarea
                className="input skill-new__desc"
                rows={2}
                placeholder="描述：什么场景下该用它。模型就是靠这句话判断要不要调用"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
            <div className="install-form__row">
              <textarea
                className="input skill-new__body"
                rows={10}
                spellCheck={false}
                placeholder="技能正文（Markdown）"
                value={content}
                onChange={(e) => setContent(e.target.value)}
              />
            </div>
            <div className="install-form__actions">
              <button className="btn btn--primary" onClick={doCreate} disabled={creating}>
                {creating ? "创建中…" : "创建技能"}
              </button>
              <button className="btn" onClick={() => setContent(SKILL_TEMPLATE)} disabled={creating}>
                填入模板
              </button>
              <span className="settings-hint">建好后可在「已安装技能」里看文件树、改正文。</span>
            </div>
          </div>
        </div>
      </section>
    </>
  );
}

/* ================= 技能详情 ================= */

function SkillDetailPanel({ name, notify, onClose }: { name: string; notify: NotifyFn; onClose: () => void }) {
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    const res = await getSkillDetail(name, (err) => notify(err.message));
    if (res) {
      setDetail(res);
      setDraft(res.skillMd);
    }
    setLoading(false);
  }, [name, notify]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async () => {
    setSaving(true);
    const res = await updateSkillContent(name, draft, (err) => notify(err.message));
    setSaving(false);
    if (!res) return;
    notify("SKILL.md 已保存，下一轮对话生效", "success");
    setEditing(false);
    await load();
  };

  const parsed = detail ? splitSkillFrontmatter(detail.skillMd) : { meta: [], body: "" };
  const groups = detail ? groupSkillFiles(detail.files) : [];

  return (
    <section className="skill-card skill-detail">
      <div className="skill-card__header">
        <div className="skill-card__icon">🔍</div>
        <div className="skill-detail__head">
          <h2 className="skill-card__title">{detail?.name ?? name}</h2>
          <p className="skill-card__desc">{detail?.description ?? "加载中…"}</p>
        </div>
        <div className="skill-detail__side">
          <button
            className="btn btn--sm"
            onClick={() => {
              if (editing) setDraft(detail?.skillMd ?? "");
              setEditing(!editing);
            }}
            disabled={loading || !detail}
          >
            {editing ? "取消编辑" : "编辑正文"}
          </button>
          <button className="btn btn--sm" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
      {loading ? (
        <div className="empty-hint">加载中…</div>
      ) : !detail ? (
        <div className="empty-hint">读不到这个技能，可能刚被卸载。</div>
      ) : (
        <div className="skill-card__body">
          <div className="skill-detail__meta">
            <span className="chip">{detail.enabled ? "启用" : "禁用"}</span>
            <span className="skill-detail__meta-item">{describeSource(detail.source)}</span>
            <span className="skill-detail__meta-item">版本 {detail.version ?? "—"}</span>
            <span className="skill-detail__meta-item">{detail.files.length} 个文件</span>
          </div>
          <div className="skill-detail__grid">
            <aside className="skill-detail__files">
              {groups.map((group) => (
                <div key={group.dir} className="skill-detail__group">
                  <div className="skill-detail__group-title">
                    {group.dir}
                    <span className="skill-detail__count">{group.items.length}</span>
                  </div>
                  {group.items.map((f) => (
                    <div key={f.path} className="skill-detail__file" title={f.path}>
                      <span className="skill-detail__badge">{fileBadge(f.path)}</span>
                      <span className="skill-detail__file-name">{f.path.split("/").pop()}</span>
                      <span className="skill-detail__file-size">{formatBytes(f.size)}</span>
                    </div>
                  ))}
                </div>
              ))}
            </aside>
            <div className="skill-detail__main">
              {editing ? (
                <>
                  <textarea
                    className="input skill-detail__editor"
                    spellCheck={false}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                  />
                  <div className="skill-detail__editor-actions">
                    <button className="btn btn--primary btn--sm" onClick={save} disabled={saving || !draft.trim()}>
                      {saving ? "保存中…" : "保存"}
                    </button>
                    <span className="settings-hint">
                      只改 SKILL.md；references / scripts 等附件不受影响。frontmatter 的 name 必须与技能名一致。
                    </span>
                  </div>
                </>
              ) : (
                <>
                  {parsed.meta.length > 0 && (
                    <dl className="skill-detail__fm">
                      {parsed.meta.map(([key, value]) => (
                        <div key={key} className="skill-detail__fm-row">
                          <dt>{key}</dt>
                          <dd>{value}</dd>
                        </div>
                      ))}
                    </dl>
                  )}
                  <div className="skill-detail__render">
                    <Markdown>{parsed.body}</Markdown>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

/* ================= 技能市场 ================= */

type InstallBody = { repo: string; path: string; ref?: string; token?: string };

function SkillMarketSection({ notify }: { notify: NotifyFn }) {
  const [collections, setCollections] = useState<MarketCollection[]>([]);
  const [loading, setLoading] = useState(true);
  const [repo, setRepo] = useState("");
  const [skillPath, setSkillPath] = useState("");
  const [ref, setRef] = useState("");
  const [token, setToken] = useState("");
  const [installing, setInstalling] = useState(false);
  const [installingKey, setInstallingKey] = useState<string | null>(null);
  const [progress, setProgress] = useState<string>("");

  const loadMarket = useCallback(async () => {
    const res = await listSkillMarket((err) => notify(err.message));
    if (res) setCollections(res.collections);
    setLoading(false);
  }, [notify]);

  useEffect(() => {
    void loadMarket();
  }, [loadMarket]);

  const fill = (r: string, p: string) => {
    setRepo(r);
    setSkillPath(p);
  };

  const reportInstall = (res: SkillInstallResult) => {
    const names = res.names ?? [res.name];
    const skipped = res.skipped?.length ?? 0;
    if (names.length > 1) {
      const shown = names.slice(0, 5).join("、") + (names.length > 5 ? " 等" : "");
      notify(
        `已安装 ${names.length} 个技能：${shown}${skipped ? `（跳过已装 ${skipped} 个）` : ""}，下一轮诊断自动生效`,
        "success",
      );
    } else {
      notify(`${names[0]} 安装成功${skipped ? `（跳过已装 ${skipped} 个）` : ""}，下一轮诊断自动生效`, "success");
    }
  };

  /** 一个流程跑完再点下一个：后端是串行 git 操作，并发点击只会互相踩 */
  const runInstall = async (body: InstallBody, key: string) => {
    setInstalling(true);
    setInstallingKey(key);
    // 后端不推进度，这里只是避免按钮长时间无反馈
    const steps = ["克隆仓库…", "校验 SKILL.md…", "复制技能文件…", "刷新注册表…"];
    let i = 0;
    setProgress(steps[0]);
    const timer = window.setInterval(() => {
      i = Math.min(i + 1, steps.length - 1);
      setProgress(steps[i]);
    }, 400);
    const res = await installSkill(body, (err) => notify(err.message));
    window.clearInterval(timer);
    setInstalling(false);
    setInstallingKey(null);
    setProgress("");
    if (!res) return;
    reportInstall(res);
    setRepo("");
    setSkillPath("");
    setRef("");
    setToken("");
    // 装完重新取市场：徽标必须跟着注册表走
    await loadMarket();
  };

  const handleInstall = () => {
    if (!repo.trim() || !skillPath.trim()) {
      notify("请填写 repo 与 path");
      return;
    }
    // 缺能力的技能装了也只能"更懂怎么排版"，产不出文件。装之前先讲清楚，别让人白装一遍。
    const target = collections
      .flatMap((c) => c.skills)
      .find((s) => s.path === skillPath.trim() && s.installed === false);
    if (target?.missingCapabilities?.length) {
      const labels = target.missingCapabilities.map((c) => c.label).join("、");
      if (!window.confirm(`${target.name} 声明需要「${labels}」，但当前工具面还没有这些能力。
装上后模型会照着技能做，但仍然无法真正执行这一步。继续安装吗？`)) {
        return;
      }
    }
    void runInstall(
      {
        repo: repo.trim(),
        path: skillPath.trim(),
        ref: ref.trim() || undefined,
        token: token.trim() || undefined,
      },
      "form",
    );
  };

  const installCollection = (col: MarketCollection) => {
    void runInstall({ repo: col.repo, path: col.collectionPath }, `col:${col.repo}`);
  };

  return (
    <>
      <section className="skill-card">
        <div className="skill-card__header">
          <div className="skill-card__icon">🛒</div>
          <div>
            <h2 className="skill-card__title">开源技能生态</h2>
            <p className="skill-card__desc">
              按集合浏览：点卡片填入单个技能，或整集合一次装完。徽标以本机注册表为准，装过就显示「已安装」。
            </p>
          </div>
        </div>
        <div className="skill-card__body">
          {loading && <div className="empty-hint">加载技能市场…</div>}
          {!loading && collections.length === 0 && (
            <div className="empty-hint">精选目录为空，可直接在下方表单填写 repo / path 安装。</div>
          )}
          {collections.map((col) => {
            const allInstalled = col.total > 0 && col.installedCount === col.total;
            const busy = installingKey === `col:${col.repo}`;
            return (
              <div key={col.repo} className="eco-source">
                <div className="eco-source__head">
                  <div className="eco-source__title">
                    <span className="eco-source__repo">{col.label}</span>
                    <span className="eco-source__desc">{col.description}</span>
                  </div>
                  <div className="eco-source__side">
                    <span className="eco-source__stat">
                      已装 {col.installedCount}/{col.total}
                    </span>
                    {col.limitedCount ? (
                      <span className="eco-source__stat eco-source__stat--warn" title="这些技能声明的能力当前工具面提供不了，装了也只能给出操作步骤">
                        {col.limitedCount} 个受能力限制
                      </span>
                    ) : null}
                    <button
                      className="btn btn--sm"
                      disabled={installing || allInstalled}
                      onClick={() => installCollection(col)}
                      title={
                        allInstalled
                          ? "该集合的技能都已安装"
                          : `安装 ${col.collectionPath} 下的全部技能（服务端按实际目录发现，可能多于本列表）`
                      }
                    >
                      {busy ? "安装中…" : allInstalled ? "已全部安装" : col.installedCount > 0 ? "补齐集合" : "安装整个集合"}
                    </button>
                  </div>
                </div>
                <div className="eco-grid">
                  {col.skills.map((s) => {
                    const badge = marketBadge(s);
                    const fromOtherRepo =
                      s.installed && s.source && parseSkillSource(s.source).kind === "github"
                        ? (parseSkillSource(s.source) as { repo: string }).repo
                        : null;
                    return (
                      <button
                        key={s.path}
                        type="button"
                        className={`eco-card${s.installed ? " eco-card--installed" : ""}`}
                        onClick={() =>
                          s.installed
                            ? notify(`${s.name} 已安装，在「已安装技能」里启停或卸载`)
                            : fill(col.repo, s.path)
                        }
                        title={
                          s.installed
                            ? `已安装${fromOtherRepo ? `（来自 ${fromOtherRepo}）` : ""}，管理请到「已安装技能」`
                            : "点击填入安装表单"
                        }
                      >
                        <div className="eco-card__top">
                          <span className="eco-card__name">{s.name}</span>
                          <span className={`tag${badge === "available" ? " tag--accent" : badge === "disabled" ? " tag--muted" : " tag--ok"}`}>
                            {BADGE_LABEL[badge]}
                          </span>
                        </div>
                        <p className="eco-card__desc">{s.description}</p>
                        {s.missingCapabilities && s.missingCapabilities.length > 0 && (
                          <p
                            className="eco-card__limit"
                            title={`当前工具面缺少：${s.missingCapabilities.map((c) => c.label).join("、")}`}
                          >
                            ⚠ {s.missingNote}
                          </p>
                        )}
                        <code className="eco-card__path">{s.path}</code>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
          <div className="settings-hint">
            需要更多来源？直接在下方表单填写 <code>repo / path</code> 安装社区技能；path 指向集合目录时会安装该目录下的全部技能。
          </div>
        </div>
      </section>

      <section className="skill-card">
        <div className="skill-card__header">
          <div className="skill-card__icon">⬇️</div>
          <div>
            <h2 className="skill-card__title">安装技能包</h2>
            <p className="skill-card__desc">从 GitHub 仓库安装（git sparse-checkout），安装后默认启用。</p>
          </div>
        </div>
        <div className="skill-card__body">
          <div className="install-form">
            <div className="install-form__row">
              <input className="input" placeholder="repo，如 anthropics/skills" value={repo} onChange={(e) => setRepo(e.target.value)} />
              <input className="input" placeholder="path，如 skills/pdf 或集合目录 skills" value={skillPath} onChange={(e) => setSkillPath(e.target.value)} />
            </div>
            <div className="install-form__row">
              <input className="input" placeholder="ref（可选，默认 main）" value={ref} onChange={(e) => setRef(e.target.value)} />
              <input className="input" placeholder="token（可选，私有仓库）" type="password" value={token} onChange={(e) => setToken(e.target.value)} />
            </div>
            <div className="install-form__actions">
              <button className="btn btn--primary" onClick={handleInstall} disabled={installing}>
                {installing ? "安装中..." : "安装"}
              </button>
              {installing && progress && <span className="install-progress">{progress}</span>}
            </div>
          </div>
        </div>
      </section>
    </>
  );
}

/* ================= Skill Factory（自主生成） ================= */

function SkillFactorySection({ notify }: { notify: NotifyFn }) {
  const [step, setStep] = useState(1);
  const [sessions, setSessions] = useState<FactorySession[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [content, setContent] = useState("");
  const [generating, setGenerating] = useState(false);
  const [pending, setPending] = useState<FactoryDraft[]>([]);

  const loadSessions = useCallback(async () => {
    const res = await listFactorySessions((err) => notify(err.message));
    if (res) setSessions(res.sessions);
  }, [notify]);

  const loadPending = useCallback(async () => {
    const res = await listFactoryPending((err) => notify(err.message));
    if (res) setPending(res.drafts);
  }, [notify]);

  useEffect(() => {
    void loadSessions();
    void loadPending();
  }, [loadSessions, loadPending]);

  const generate = async () => {
    if (!sessionId) return;
    setGenerating(true);
    const res = await generateFactoryDraft(sessionId, (err) => notify(err.message));
    setGenerating(false);
    if (!res) return;
    setName(res.name);
    setContent(res.content);
    setStep(2);
    notify("已从会话时间线提取 playbook，生成预览", "success");
  };

  const submitDraft = async () => {
    if (!name.trim()) {
      notify("请填写技能名称");
      return;
    }
    const res = await approveFactoryDraft(name.trim(), content, (err) => notify(err.message));
    if (!res) return;
    notify(`技能 ${res.name} 已入库`, "success");
    setStep(3);
    void loadPending();
  };

  const discardDraft = async (draftName: string) => {
    const res = await rejectFactoryDraft(draftName, (err) => notify(err.message));
    if (!res) return;
    notify("草稿已丢弃", "success");
    void loadPending();
  };

  return (
    <section className="skill-card">
      <div className="skill-card__header">
        <div className="skill-card__icon">🏭</div>
        <div>
          <h2 className="skill-card__title">Skill Factory — 自主生成技能</h2>
          <p className="skill-card__desc">
            从历史诊断会话中提取时间线与结论，由 LLM 生成标准化 SKILL.md playbook，人工审核后入库供后续诊断召回。
          </p>
        </div>
        <div className="factory-steps">
          {["选择会话", "生成预览", "审核入库"].map((s, i) => (
            <span key={s} className={`factory-step${step > i ? " factory-step--done" : ""}${step === i + 1 ? " factory-step--active" : ""}`}>
              {i + 1}. {s}
            </span>
          ))}
        </div>
      </div>
      <div className="skill-card__body">
        {step === 1 && (
          <>
            <div className="factory-session-list">
              {sessions.length === 0 && <div className="settings-hint">暂无已得出结论的会话，先完成一次诊断后再来沉淀。</div>}
              {sessions.map((s) => (
                <label key={s.id} className={`factory-session${sessionId === s.id ? " factory-session--selected" : ""}`}>
                  <input
                    type="radio"
                    name="factory-session"
                    checked={sessionId === s.id}
                    onChange={() => setSessionId(s.id)}
                  />
                  <div className="factory-session__main">
                    <div className="factory-session__title">{s.title}</div>
                    <div className="factory-session__meta">
                      结论：{s.concluded?.summary ?? "—"} · {s.planSteps ?? 0} 步 · 工具 {(s.tools ?? []).join(" / ") || "—"}
                    </div>
                  </div>
                </label>
              ))}
            </div>
            <div className="skill-card__actions">
              <button className="btn btn--primary" disabled={!sessionId || generating} onClick={generate}>
                {generating ? "提取时间线并生成中…" : "下一步：生成 SKILL.md 预览"}
              </button>
            </div>
          </>
        )}
        {step >= 2 && (
          <>
            <div className="form-group">
              <label className="form-label">技能名称（skill 标识）</label>
              <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
            </div>
            <div className="form-group">
              <label className="form-label">SKILL.md 内容（可编辑）</label>
              <textarea className="factory-editor" value={content} onChange={(e) => setContent(e.target.value)} rows={16} spellCheck={false} />
            </div>
            <div className="skill-card__actions">
              <button className="btn" onClick={() => setStep(1)}>← 上一步</button>
              <span className="factory-hint">提交后由 Policy Engine 校验工具名与 allowlist，通过后写入技能库。</span>
              <button className="btn btn--primary" onClick={submitDraft}>提交审核入库</button>
            </div>
          </>
        )}
        {pending.length > 0 && (
          <div className="factory-session-list" style={{ marginTop: 12 }}>
            <div className="settings-hint">待审核草稿：</div>
            {pending.map((d) => (
              <div key={d.name} className="factory-session">
                <div className="factory-session__main">
                  <div className="factory-session__title">{d.name}</div>
                </div>
                <button className="btn btn--sm btn--danger-ghost" onClick={() => discardDraft(d.name)}>丢弃</button>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function SkillPackagesSection({ notify, onInspect }: { notify: NotifyFn; onInspect: (name: string) => void }) {
  const [skills, setSkills] = useState<SkillPackageInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    const res = await listSkills((err) => notify(err.message));
    if (res) setSkills(res.skills);
    setLoading(false);
  };

  useEffect(() => {
    load();
  }, []);

  const handleToggle = async (s: SkillPackageInfo) => {
    setBusy(s.name);
    const res = await setSkillEnabled(s.name, !s.enabled, (err) => notify(err.message));
    if (res) {
      notify(`${s.name} 已${s.enabled ? "禁用" : "启用"}`, "success");
      await load();
    }
    setBusy(null);
  };

  const handleUninstall = async (s: SkillPackageInfo) => {
    if (!window.confirm(`确认卸载技能 ${s.name}？`)) return;
    setBusy(s.name);
    const res = await uninstallSkill(s.name, (err) => notify(err.message));
    if (res) {
      notify(`${s.name} 已卸载`, "success");
      await load();
    }
    setBusy(null);
  };

  const enabledCount = skills.filter((s) => s.enabled).length;
  // 按来源集合分组（GitHub 仓库 / 本地安装 / 内置技能），一眼看出「哪一组装进来的」
  const groups = groupInstalledSkills(skills);

  return (
    <section className="skill-card skill-packages">
      <div className="skill-card__header">
        <div className="skill-card__icon">🧩</div>
        <div>
          <h2 className="skill-card__title">已安装技能包</h2>
          <p className="skill-card__desc">
            共 {skills.length} 个、{groups.length} 个集合，启用 {enabledCount} 个。诊断时按相关性自动召回并注入指令。
          </p>
        </div>
      </div>
      <div className="skill-card__body">
        {loading ? (
          <div className="empty-hint">加载中...</div>
        ) : skills.length === 0 ? (
          <div className="empty-hint">暂无已安装技能包，可在「技能市场」安装。</div>
        ) : (
          groups.map((group) => (
            <div key={group.key} className="skill-group">
              <div className="skill-group__head">
                <span className="skill-group__title">{group.title}</span>
                <span className="skill-group__meta">
                  {group.skills.length} 个 · 启用 {group.skills.filter((s) => s.enabled).length} 个
                </span>
              </div>
              <div className="skill-package-grid">
                {group.skills.map((s) => {
                  const builtin = s.name.startsWith("sre-");
                  return (
                    <div key={s.name} className={`skill-package-card${s.enabled ? "" : " skill-package-card--disabled"}`}>
                      <div className="skill-package-card__header">
                        <span className="chip">{s.enabled ? "启用" : "禁用"}</span>
                        {builtin && <span className="chip chip--builtin">内置</span>}
                      </div>
                      <h3 className="skill-package-card__title">{s.name}</h3>
                      <p className="skill-package-card__desc" title={s.description}>
                        {s.description}
                      </p>
                      <div className="skill-package-card__meta">
                        <span>references {s.references.length}</span>
                        <span>scripts {s.scripts.length}</span>
                        {s.version && <span>{s.version}</span>}
                      </div>
                      <div className="skill-package-card__actions">
                        <button className="btn btn--sm" onClick={() => onInspect(s.name)}>
                          查看
                        </button>
                        <label className="toggle">
                          <input type="checkbox" checked={s.enabled} disabled={busy === s.name} onChange={() => handleToggle(s)} />
                          <span className="toggle__track" />
                          <span className="toggle__label">{s.enabled ? "启用" : "禁用"}</span>
                        </label>
                        {!builtin && (
                          <button className="btn btn--sm btn--danger-ghost" disabled={busy === s.name} onClick={() => handleUninstall(s)}>
                            卸载
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))
        )}
      </div>
    </section>
  );
}

/* ================= Draw.io 流程图 ================= */

function DrawioFlowchartSkill({ notify }: { notify: NotifyFn }) {
  const [title, setTitle] = useState("日志调用关系流程图");
  const [relations, setRelations] = useState<LogRelation[]>([
    { source: "order-api", target: "payment-service", relation: "调用支付" },
    { source: "payment-service", target: "mysql", relation: "写入订单" },
    { source: "order-api", target: "redis", relation: "缓存读取" },
  ]);
  const [loading, setLoading] = useState(false);
  const [exportLoading, setExportLoading] = useState<"png" | "svg" | "pdf" | null>(null);
  const [result, setResult] = useState<{ xml: string; outputPath: string; nodeCount: number; edgeCount: number } | null>(null);
  const [preview, setPreview] = useState<string | null>(null);

  const addRelation = () => {
    setRelations([...relations, { source: "", target: "", relation: "" }]);
  };

  const updateRelation = (index: number, field: keyof LogRelation, value: string) => {
    const next = [...relations];
    next[index] = { ...next[index], [field]: value };
    setRelations(next);
  };

  const removeRelation = (index: number) => {
    const next = [...relations];
    next.splice(index, 1);
    setRelations(next);
  };

  const handleGenerate = async () => {
    const valid = relations.filter((r) => r.source.trim() && r.target.trim());
    if (valid.length === 0) {
      notify("请至少填写一条有效的日志关系");
      return;
    }
    setLoading(true);
    setResult(null);
    setPreview(null);
    const res = await generateDrawioFlowchart(valid, title.trim() || undefined, (err) => notify(err.message));
    if (!res) {
      setLoading(false);
      return;
    }
    setResult({
      xml: res.xml,
      outputPath: res.output_path,
      nodeCount: res.node_count,
      edgeCount: res.edge_count,
    });
    // 自动生成 PNG 预览
    const pngRes = await exportDrawioDiagram(res.output_path, "png", (err) => notify(err.message));
    setLoading(false);
    if (pngRes) {
      setPreview(`data:image/png;base64,${pngRes.data}`);
    }
  };

  const downloadFromBase64 = (base64: string, filename: string, mime: string) => {
    const link = document.createElement("a");
    link.href = `data:${mime};base64,${base64}`;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const handleExport = async (format: "png" | "svg" | "pdf") => {
    if (!result) return;
    setExportLoading(format);
    const res = await exportDrawioDiagram(result.outputPath, format, (err) => notify(err.message));
    setExportLoading(null);
    if (!res) return;
    const mime = format === "png" ? "image/png" : format === "svg" ? "image/svg+xml" : "application/pdf";
    const filename = res.output_path.split("/").pop() || `diagram.${format}`;
    downloadFromBase64(res.data, filename, mime);
    if (format === "png" || format === "svg") {
      setPreview(`data:${mime};base64,${res.data}`);
    }
  };

  return (
    <div className="skill-card">
      <div className="skill-card__header">
        <div className="skill-card__icon">📊</div>
        <div>
          <h2 className="skill-card__title">Draw.io 流程图</h2>
          <p className="skill-card__desc">根据日志调用/依赖关系自动生成 draw.io 流程图,并导出为 PNG/SVG/PDF。</p>
        </div>
      </div>

      <div className="skill-card__body">
        <div className="form-group">
          <label className="form-label">流程图标题</label>
          <input
            className="input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="例如: 订单核心链路调用关系"
          />
        </div>

        <div className="form-group">
          <div className="form-label-row">
            <label className="form-label">日志关系</label>
            <button className="btn btn--sm btn--ghost" onClick={addRelation}>+ 添加关系</button>
          </div>
          <div className="relation-list">
            {relations.map((rel, i) => (
              <div key={i} className="relation-row">
                <input className="input input--sm" placeholder="源节点" value={rel.source} onChange={(e) => updateRelation(i, "source", e.target.value)} />
                <span className="relation-arrow">→</span>
                <input className="input input--sm" placeholder="目标节点" value={rel.target} onChange={(e) => updateRelation(i, "target", e.target.value)} />
                <input className="input input--sm" placeholder="关系标签" value={rel.relation} onChange={(e) => updateRelation(i, "relation", e.target.value)} />
                <button className="btn btn--sm btn--danger-ghost" onClick={() => removeRelation(i)}>删除</button>
              </div>
            ))}
          </div>
        </div>

        <div className="skill-card__actions">
          <button className="btn btn--primary" onClick={handleGenerate} disabled={loading}>
            {loading ? "生成并预览中..." : "生成流程图"}
          </button>
        </div>

        {result && (
          <div className="skill-card__result">
            <div className="result-meta">
              <span>节点: <strong>{result.nodeCount}</strong></span>
              <span>边: <strong>{result.edgeCount}</strong></span>
            </div>

            {preview && (
              <DrawioImageViewer
                src={preview}
                alt={title || "流程图预览"}
                className="preview-frame"
                caption="点击预览可全屏缩放"
              />
            )}

            <div className="download-actions">
              <a className="btn btn--secondary btn--sm" href={downloadDrawioUrl(result.outputPath)} download>
                下载 .drawio
              </a>
              {(["png", "svg", "pdf"] as const).map((fmt) => (
                <button
                  key={fmt}
                  className="btn btn--secondary btn--sm"
                  onClick={() => handleExport(fmt)}
                  disabled={exportLoading === fmt}
                >
                  {exportLoading === fmt ? "导出中..." : `下载 ${fmt.toUpperCase()}`}
                </button>
              ))}
            </div>

            <details className="xml-preview">
              <summary>查看 mxGraph XML</summary>
              <pre>{result.xml}</pre>
            </details>
          </div>
        )}
      </div>
    </div>
  );
}
