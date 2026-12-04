/**
 * 技能市场与已安装列表的纯函数：来源解析、按集合分组、徽标状态。
 *
 * 这些判断曾经散在组件里，且「已安装」用的是精选清单（`/skills/curated`）——
 * 于是装好的技能仍显示「可安装」，清单里有但从没装过的却显示「已收录」。
 * 现在统一以注册表为准，判断逻辑收敛到这里，方便单测锁住。
 */
import type { SkillPackageInfo } from "./api.js";

export type SkillSource =
  | { kind: "github"; repo: string; path: string }
  /** 用户上传的 zip 技能包，filename 是原始文件名 */
  | { kind: "upload"; filename: string }
  | { kind: "local" };

/** `github:anthropics/skills:skills/docx` → {repo, path}；`upload:x.zip` → {filename} */
export function parseSkillSource(source?: string | null): SkillSource {
  const raw = (source || "").trim();
  if (!raw) return { kind: "local" };
  if (raw.startsWith("upload:")) return { kind: "upload", filename: raw.slice("upload:".length) || "压缩包" };
  if (!raw.startsWith("github:")) return { kind: "local" };
  // 仓库名固定 owner/repo，剩下的是仓库内路径
  const body = raw.slice("github:".length);
  const firstSlash = body.indexOf(":");
  const secondSlash = body.indexOf("/");
  if (firstSlash === -1 || secondSlash === -1 || secondSlash > firstSlash) return { kind: "local" };
  const repo = body.slice(0, firstSlash);
  const path = body.slice(firstSlash + 1);
  if (!repo.includes("/") || !path) return { kind: "local" };
  return { kind: "github", repo, path };
}

/** 集合名（分组标题）：GitHub 仓库名 / 上传包 / 内置技能 / 本地安装 */
export function collectionLabel(skill: Pick<SkillPackageInfo, "name" | "source">): string {
  const source = parseSkillSource(skill.source);
  if (source.kind === "github") return source.repo;
  if (source.kind === "upload") return "本地上传";
  if (skill.name.startsWith("sre-")) return "内置技能";
  return "本地安装";
}

/** 分组键：与标题一一对应，避免「内置」和「本地」因为都解析成无来源而被并成一组 */
export function collectionKey(skill: Pick<SkillPackageInfo, "name" | "source">): string {
  const source = parseSkillSource(skill.source);
  if (source.kind === "github") return `github:${source.repo}`;
  if (source.kind === "upload") return "upload";
  if (skill.name.startsWith("sre-")) return "builtin";
  return "local";
}

export interface SkillGroup {
  key: string;
  title: string;
  skills: SkillPackageInfo[];
}

/** 「已安装技能」按来源集合分组：GitHub 仓库优先，其次本地，内置技能垫底 */
export function groupInstalledSkills(skills: SkillPackageInfo[]): SkillGroup[] {
  const groups = new Map<string, SkillGroup>();
  for (const skill of skills) {
    const key = collectionKey(skill);
    const group = groups.get(key) ?? { key, title: collectionLabel(skill), skills: [] };
    group.skills.push(skill);
    groups.set(key, group);
  }
  const weight = (group: SkillGroup) => {
    if (group.key.startsWith("github:")) return 0;
    if (group.key === "upload") return 1;
    return group.key === "local" ? 2 : 3;
  };
  return [...groups.values()]
    .map((group) => ({ ...group, skills: [...group.skills].sort((a, b) => a.name.localeCompare(b.name)) }))
    .sort((a, b) => weight(a) - weight(b) || a.title.localeCompare(b.title));
}

export type MarketBadge = "installed" | "disabled" | "available";

/** 市场卡片徽标：只认注册表里的安装态 */
export function marketBadge(skill: { installed: boolean; enabled?: boolean }): MarketBadge {
  if (!skill.installed) return "available";
  return skill.enabled === false ? "disabled" : "installed";
}

export const BADGE_LABEL: Record<MarketBadge, string> = {
  installed: "已安装",
  disabled: "已安装·已禁用",
  available: "可安装",
};

/**
 * 拆出 SKILL.md 的 frontmatter。
 *
 * 详情面板要把 name/description 这些元数据单独排成一行行，剩下的正文才交给
 * Markdown 渲染 —— 直接把整篇塞进渲染器，开头会多出一条 `---` 分隔线。
 */
export function splitSkillFrontmatter(text: string): { meta: Array<[string, string]>; body: string } {
  const raw = (text || "").replace(/\r\n/g, "\n");
  if (!raw.startsWith("---\n")) return { meta: [], body: raw.trim() };
  const end = raw.indexOf("\n---", 4);
  if (end === -1) return { meta: [], body: raw.trim() };
  const meta: Array<[string, string]> = [];
  for (const line of raw.slice(4, end).split("\n")) {
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (m) meta.push([m[1], m[2].trim().replace(/^["']|["']$/g, "")]);
  }
  return { meta, body: raw.slice(end + 4).trim() };
}
