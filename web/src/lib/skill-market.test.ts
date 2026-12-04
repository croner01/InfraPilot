import { describe, expect, it } from "vitest";
import type { SkillPackageInfo } from "./api.js";
import {
  BADGE_LABEL,
  collectionLabel,
  groupInstalledSkills,
  marketBadge,
  parseSkillSource,
  splitSkillFrontmatter,
} from "./skill-market.js";

function skill(name: string, source?: string): SkillPackageInfo {
  return {
    name,
    description: "",
    enabled: true,
    references: [],
    scripts: [],
    assets: [],
    source,
  };
}

describe("parseSkillSource", () => {
  it("splits a github source into repo and in-repo path", () => {
    expect(parseSkillSource("github:anthropics/skills:skills/docx")).toEqual({
      kind: "github",
      repo: "anthropics/skills",
      path: "skills/docx",
    });
  });

  it("treats missing or unknown sources as local", () => {
    expect(parseSkillSource(undefined)).toEqual({ kind: "local" });
    expect(parseSkillSource("")).toEqual({ kind: "local" });
    expect(parseSkillSource("zip:upload")).toEqual({ kind: "local" });
  });

  it("does not mistake a repo without owner for a collection", () => {
    expect(parseSkillSource("github:skills:skills/docx")).toEqual({ kind: "local" });
  });

  it("recognises an uploaded archive and keeps its file name", () => {
    expect(parseSkillSource("upload:pcap-analysis.zip")).toEqual({
      kind: "upload",
      filename: "pcap-analysis.zip",
    });
    // 老数据里 source 可能只有前缀，不能因此渲染出空标题
    expect(parseSkillSource("upload:")).toEqual({ kind: "upload", filename: "压缩包" });
  });
});

describe("collectionLabel", () => {
  it("names the collection after the github repo", () => {
    expect(collectionLabel({ name: "docx", source: "github:anthropics/skills:skills/docx" })).toBe("anthropics/skills");
  });

  it("labels builtin and local skills separately", () => {
    expect(collectionLabel({ name: "sre-systematic-debugging" })).toBe("内置技能");
    expect(collectionLabel({ name: "ceph-rbd-108" })).toBe("本地安装");
    expect(collectionLabel({ name: "pcap-analysis", source: "upload:pcap-analysis.zip" })).toBe("本地上传");
  });
});

describe("groupInstalledSkills", () => {
  it("groups by collection with github first and builtin last", () => {
    const groups = groupInstalledSkills([
      skill("sre-systematic-debugging"),
      skill("docx", "github:anthropics/skills:skills/docx"),
      skill("pdf", "github:anthropics/skills:skills/pdf"),
      skill("ceph-rbd-108"),
      skill("playwright", "github:openai/skills:skills/.curated/playwright"),
    ]);

    expect(groups.map((g) => g.title)).toEqual(["anthropics/skills", "openai/skills", "本地安装", "内置技能"]);
    expect(groups[0].skills.map((s) => s.name)).toEqual(["docx", "pdf"]);
    expect(groups[1].skills.map((s) => s.name)).toEqual(["playwright"]);
  });

  it("puts uploaded skills between github and local", () => {
    const groups = groupInstalledSkills([
      skill("sre-systematic-debugging"),
      skill("pcap-analysis", "upload:pcap-analysis.zip"),
      skill("ceph-rbd-108"),
    ]);

    expect(groups.map((g) => g.key)).toEqual(["upload", "local", "builtin"]);
  });

  it("returns no groups for an empty list", () => {
    expect(groupInstalledSkills([])).toEqual([]);
  });
});

describe("marketBadge", () => {
  it("only trusts the registry, not the curated catalogue", () => {
    expect(marketBadge({ installed: true, enabled: true })).toBe("installed");
    expect(marketBadge({ installed: false })).toBe("available");
  });

  it("flags an installed but disabled skill", () => {
    expect(marketBadge({ installed: true, enabled: false })).toBe("disabled");
    expect(BADGE_LABEL.disabled).toBe("已安装·已禁用");
  });
});

describe("splitSkillFrontmatter", () => {
  it("separates meta from body so the render starts at the real content", () => {
    const { meta, body } = splitSkillFrontmatter(
      "---\nname: pcap-analysis\ndescription: 抓包分析\n---\n\n# 标题\n\n正文\n",
    );

    expect(meta).toEqual([
      ["name", "pcap-analysis"],
      ["description", "抓包分析"],
    ]);
    expect(body.startsWith("# 标题")).toBe(true);
  });

  it("strips matching quotes around values", () => {
    const { meta } = splitSkillFrontmatter('---\nname: x\ndescription: "带引号"\n---\n正文');
    expect(meta[1]).toEqual(["description", "带引号"]);
  });

  it("handles CRLF and documents without frontmatter", () => {
    const crlf = splitSkillFrontmatter("---\r\nname: x\r\ndescription: d\r\n---\r\n\r\n正文");
    expect(crlf.meta).toHaveLength(2);
    expect(crlf.body).toBe("正文");

    const plain = splitSkillFrontmatter("# 只有正文");
    expect(plain.meta).toEqual([]);
    expect(plain.body).toBe("# 只有正文");
  });

  it("treats an unclosed frontmatter as plain body", () => {
    const { meta, body } = splitSkillFrontmatter("---\nname: x\n没有闭合");
    expect(meta).toEqual([]);
    expect(body.startsWith("---")).toBe(true);
  });
});
